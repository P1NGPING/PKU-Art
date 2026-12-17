import { downloadIcon } from './icon.js';
import { createHlsOutput, downloadHlsVideo, cleanLegacyRecordings } from './hls-download.js';
import { DownloadControl } from './download-control.js';

const courseOrigin = 'https://course.pku.edu.cn';
const playerOrigin = 'https://onlineroomse.pku.edu.cn';
const requestInfo = 'pku-art:recording-info:v2';
const parallelDownloads = 2;
const downloadFrameName = 'pku-art-recording-download';

function muteDownloadPlayer() {
    if (typeof HTMLMediaElement === 'undefined') return;
    const mute = media => {
        if (!media.muted) media.muted = true;
    };
    const muteTree = node => {
        if (node instanceof HTMLMediaElement) mute(node);
        node.querySelectorAll?.('video,audio').forEach(mute);
    };
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
        // Also covers a detached Audio element before its first sample plays.
        mute(this);
        return play.apply(this, args);
    };
    const onMediaEvent = event => {
        if (event.target instanceof HTMLMediaElement) mute(event.target);
    };
    document.addEventListener('play', onMediaEvent, true);
    document.addEventListener('volumechange', onMediaEvent, true);
    new MutationObserver(records => {
        for (const record of records) record.addedNodes.forEach(muteTree);
    }).observe(document, { childList: true, subtree: true });
    muteTree(document);
}

async function streamMp4(url, writer, control, onProgress) {
    // GM's streaming request also supports legacy MP4 servers without CORS.
    let request;
    const abort = () => request?.abort();
    control.signal.addEventListener('abort', abort);
    try {
        let reader, total;
        try {
            const response = await fetch(url, { credentials: 'include', signal: control.signal });
            if (!response.ok) throw new Error(`读取 MP4 失败（HTTP ${response.status}）`);
            total = Number(response.headers.get('content-length'));
            reader = response.body.getReader();
        } catch (error) {
            control.signal.throwIfAborted();
            if (!(error instanceof TypeError) || typeof GM_xmlhttpRequest !== 'function') throw error;
            const response = await new Promise((resolve, reject) => {
                request = GM_xmlhttpRequest({
                    method: 'GET', url, responseType: 'stream', fetch: true,
                    onloadstart: resolve,
                    onerror: () => reject(new Error('读取 MP4 失败')),
                    onabort: () => reject(new DOMException('下载已取消', 'AbortError')),
                });
            });
            if (response.status >= 400 || !response.response?.getReader) throw new Error('无法读取 MP4 视频流');
            total = Number(/^content-length:\s*(\d+)/im.exec(response.responseHeaders || '')?.[1]);
            reader = response.response.getReader();
        }
        let loaded = 0;
        while (true) {
            await control.wait();
            const { value, done } = await reader.read();
            if (done) break;
            await control.wait();
            await writer.write(value);
            loaded += value.byteLength;
            onProgress({ fraction: total > 0 ? loaded / total : null });
        }
        if (!loaded) throw new Error('MP4 视频为空');
        await writer.close();
    } finally {
        abort();
        control.signal.removeEventListener('abort', abort);
    }
}

export function serveDirectoryDownload(getRecording) {
    if (window.parent === window) return;
    let silenced = window.name === downloadFrameName;
    if (silenced) muteDownloadPlayer();
    window.addEventListener('message', (event) => {
        if (event.origin !== courseOrigin || event.source !== window.parent || event.data !== requestInfo) return;
        const recording = getRecording();
        const port = event.ports[0];
        if (!port) return;
        // A redirect can clear window.name. The directory handshake still identifies this frame.
        if (!silenced) {
            muteDownloadPlayer();
            silenced = true;
        }
        if (!recording) {
            port.close();
            return;
        }
        const { fileName, isHls, downloadUrl } = recording;
        port.postMessage({ fileName });
        const control = new DownloadControl();
        const onProgress = progress => port.postMessage({ progress });
        port.onmessage = async ({ data }) => {
            if (data.action === 'cancel') return control.cancel();
            if (data.action === 'pause' || data.action === 'resume') return control.setPaused(data.action === 'pause');
            const writer = data.stream.getWriter();
            try {
                await control.wait();
                if (isHls) {
                    await downloadHlsVideo({
                        playlistUrl: downloadUrl, fileName, output: writer, onProgress,
                        signal: control.signal, waitWhilePaused: () => control.wait(),
                    });
                } else {
                    await streamMp4(downloadUrl, writer, control, onProgress);
                }
                port.postMessage({ done: true });
            } catch (error) {
                await writer.abort(error).catch(() => {});
                port.postMessage({ error: error.message });
            } finally {
                port.close();
            }
        };
    });
}

async function downloadRecording(entry, update) {
    const { link, control } = entry;
    const { signal } = control;
    const response = await fetch(link.href, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
    if (!response.ok) throw new Error('无法打开观看页面');
    const wrapper = new DOMParser().parseFromString(await response.text(), 'text/html');
    // Blackboard's Prototype.js replaces Array.from and ignores its mapping callback.
    let player;
    for (const frame of wrapper.querySelectorAll('iframe[src]')) {
        const url = new URL(frame.getAttribute('src'), response.url);
        if (url.origin === playerOrigin || url.origin === 'https://yjapise.pku.edu.cn') {
            player = url;
            break;
        }
    }
    if (!player) throw new Error('找不到播放器，请刷新目录并确认可以观看');

    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.name = downloadFrameName;
    frame.allow = "autoplay 'none'";
    frame.src = player.href;
    let port;
    let output;
    let timer;
    let poll;
    let rejectTransfer;
    let transferring = false;
    const resetTimeout = () => {
        clearTimeout(timer);
        if (!control.paused && !entry.finalizing) timer = setTimeout(() => rejectTransfer(new Error('播放器长时间无响应')), 300000);
    };
    const onControl = () => {
        if (signal.aborted) {
            port?.postMessage({ action: 'cancel' });
            rejectTransfer?.(signal.reason);
        } else if (transferring) {
            port.postMessage({ action: control.paused ? 'pause' : 'resume' });
            resetTimeout();
        }
    };
    control.addEventListener('change', onControl);
    try {
        await control.wait();
        const recording = await new Promise((resolve, reject) => {
            rejectTransfer = reject;
            timer = setTimeout(() => reject(new Error('读取录播信息超时，请刷新目录后重试')), 45000);
            poll = setInterval(() => {
                port?.close();
                const channel = new MessageChannel();
                port = channel.port1;
                port.onmessage = ({ data }) => {
                    clearInterval(poll);
                    clearTimeout(timer);
                    resolve(data);
                };
                frame.contentWindow.postMessage(requestInfo, playerOrigin, [channel.port2]);
            }, 750);
            document.body.append(frame);
        });
        await control.wait();
        output = await createHlsOutput(recording.fileName, false);
        await control.wait();
        const { writable, readable } = new TransformStream();
        const sink = new WritableStream({
            async write(chunk) {
                await control.wait();
                await output.write(chunk);
            },
            async close() {
                await control.wait();
                entry.finalizing = true;
                clearTimeout(timer);
                update('正在保存…', 1);
                await output.close();
            },
        });
        const transfer = new Promise((resolve, reject) => {
            rejectTransfer = reject;
            transferring = true;
            resetTimeout();
            port.onmessage = ({ data }) => {
                resetTimeout();
                if (data.error) reject(new Error(data.error));
                else if (data.done) resolve();
                else if (data.progress) {
                    const p = data.progress;
                    const fraction = p.totalSegments ? p.completedSegments / p.totalSegments : p.fraction;
                    update(p.status === 'warning' ? '网络重试中' : '下载中', fraction);
                }
            };
            port.postMessage({ stream: writable }, [writable]);
        });
        const saving = readable.pipeTo(sink, { signal });
        try {
            await Promise.all([transfer, saving]);
        } catch (error) {
            control.cancel();
            await saving.catch(() => {});
            throw error;
        }
    } catch (error) {
        await output?.abort().catch(() => {});
        throw error;
    } finally {
        control.removeEventListener('change', onControl);
        clearInterval(poll);
        clearTimeout(timer);
        port?.close();
        frame.remove();
    }
}

function button(text, className) {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = className;
    node.textContent = text;
    return node;
}

function meter(label) {
    const node = document.createElement('progress');
    node.max = 1;
    node.setAttribute('aria-label', label);
    return node;
}

export function initializeRecordingDirectory() {
    if (location.origin !== courseOrigin || !location.pathname.endsWith('/videoList.action')) return;
    void cleanLegacyRecordings();
    const mount = () => {
        const table = document.querySelector('#listContainer_datatable');
        if (!table) return;
        const entries = [];
        const jobs = new Set();
        const queue = [];
        let active = 0;
        const all = document.createElement('input');
        all.type = 'checkbox';
        all.className = 'pku-recording-check';
        all.title = '全选本页';
        all.setAttribute('aria-label', all.title);
        const batch = button('', 'pku-art-batch-download-btn pku-art-download-all-btn');
        batch.innerHTML = downloadIcon;
        batch.firstElementChild.setAttribute('aria-hidden', 'true');
        const caption = document.createElement('span');
        batch.append(caption);
        const summary = document.createElement('div');
        summary.className = 'pku-recording-summary';
        summary.hidden = true;
        const totalBar = meter('本批下载总进度');
        const summaryText = document.createElement('span');
        summary.append(totalBar, summaryText);

        function refresh() {
            const available = entries.filter(e => !e.control);
            const count = available.filter(e => e.check.checked).length;
            all.disabled = !available.length;
            all.checked = !!count && count === available.length;
            all.indeterminate = count > 0 && count < available.length;
            batch.disabled = count === 0;
            caption.textContent = count ? `下载选中（${count}）` : '下载选中';
            for (const e of entries) {
                e.check.disabled = e.start.disabled = !!e.control;
                e.pause.hidden = !e.control || e.finalizing;
                e.cancel.hidden = !e.control || e.finalizing;
                e.pause.textContent = e.control?.paused ? '继续' : '暂停';
            }
            renderSummary();
        }

        function renderSummary() {
            if (!jobs.size) return;
            let sum = 0, done = 0, failed = 0, cancelled = 0;
            for (const job of jobs) {
                sum += job.fraction || 0;
                if (job.state === 'done') done++;
                if (job.state === 'failed') failed++;
                if (job.state === 'cancelled') cancelled++;
            }
            totalBar.value = sum / jobs.size;
            summary.hidden = false;
            summaryText.textContent = `总进度 ${Math.floor(totalBar.value * 100)}% · 已完成 ${done}/${jobs.size}` +
                (failed ? ` · 失败 ${failed}` : '') + (cancelled ? ` · 已取消 ${cancelled}` : '');
        }

        function renderRow(e) {
            e.status.textContent = (e.control?.paused ? '已暂停' : e.message) +
                (e.control && e.fraction != null ? ` ${Math.floor(e.fraction * 100)}%` : '');
            e.bar.hidden = !e.control;
            if (e.fraction == null) e.bar.removeAttribute('value');
            else e.bar.value = e.fraction;
        }

        function finish(e, state, message) {
            e.state = state;
            e.message = message;
            e.control = null;
            if (state === 'done') {
                e.fraction = 1;
                e.check.checked = false;
            }
            e.status.dataset.state = state === 'failed' ? 'error' : state;
            renderRow(e);
            refresh();
        }

        async function startJob(e) {
            active++;
            e.state = 'running';
            e.message = '正在读取录播…';
            renderRow(e);
            try {
                await downloadRecording(e, (message, fraction) => {
                    e.message = message;
                    if (Number.isFinite(fraction)) e.fraction = Math.min(1, Math.max(0, fraction));
                    renderRow(e);
                    if (e.finalizing) refresh();
                    else renderSummary();
                });
                finish(e, 'done', '已交给浏览器保存');
            } catch (error) {
                const cancelled = e.cancelRequested;
                finish(e, cancelled ? 'cancelled' : 'failed', cancelled ? '已取消' : `下载失败：${error.message}`);
            } finally {
                active--;
                pump();
            }
        }

        function pump() {
            while (active < parallelDownloads) {
                const i = queue.findIndex(e => !e.control.paused);
                if (i < 0) return;
                void startJob(queue.splice(i, 1)[0]);
            }
        }

        function enqueue(items) {
            if (!active && !queue.length) jobs.clear();
            for (const e of items) {
                if (e.control) continue;
                Object.assign(e, { control: new DownloadControl(), state: 'queued', fraction: null,
                    message: '等待下载', finalizing: false, cancelRequested: false });
                delete e.status.dataset.state;
                jobs.add(e);
                queue.push(e);
                renderRow(e);
            }
            refresh();
            pump();
        }

        for (const row of table.querySelectorAll('#listContainer_databody tr')) {
            const link = row.querySelector('a[href*="playVideo.action"]');
            if (!link || link.origin !== courseOrigin) continue;
            const name = row.cells[0].innerText.trim();
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'pku-recording-check';
            check.setAttribute('aria-label', '选择 ' + name);
            row.cells[0].prepend(check);
            const start = button('下载', 'pku-recording-download');
            const pause = button('暂停', 'pku-recording-download');
            const cancel = button('取消', 'pku-recording-download');
            const status = document.createElement('span');
            status.className = 'pku-recording-status';
            const bar = meter(name + ' 下载进度');
            bar.hidden = true;
            link.after(start, pause, cancel, status, bar);
            const e = { link, check, start, pause, cancel, status, bar };
            entries.push(e);
            start.onclick = () => enqueue([e]);
            pause.onclick = () => {
                e.control.setPaused(!e.control.paused);
                renderRow(e);
                refresh();
                pump();
            };
            cancel.onclick = () => {
                e.cancelRequested = true;
                e.control.cancel();
                if (e.state === 'queued') {
                    queue.splice(queue.indexOf(e), 1);
                    finish(e, 'cancelled', '已取消');
                    pump();
                }
            };
            check.onchange = refresh;
        }
        if (!entries.length) return;
        all.onchange = () => {
            for (const e of entries) if (!e.control) e.check.checked = all.checked;
            refresh();
        };
        batch.onclick = () => enqueue(entries.filter(e => !e.control && e.check.checked));
        const firstHeader = table.tHead?.rows[0]?.cells[0];
        if (firstHeader) firstHeader.prepend(all);
        else table.before(all);
        const title = document.querySelector('#pageTitleDiv');
        if (title) title.append(batch);
        else table.before(batch);
        table.before(summary);
        refresh();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
}

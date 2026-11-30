import { downloadIcon } from './icon.js';
import { createHlsOutput, downloadHlsVideo } from './hls-download.js';

const courseOrigin = 'https://course.pku.edu.cn';
const playerOrigin = 'https://onlineroomse.pku.edu.cn';
const requestInfo = 'pku-art:recording-info';

// Only the directory that embedded this player can start a transfer.
export function serveDirectoryDownload(getRecording) {
    if (window.parent === window) return;
    window.addEventListener('message', (event) => {
        if (event.origin !== courseOrigin || event.source !== window.parent || event.data !== requestInfo) return;
        const recording = getRecording();
        const port = event.ports[0];
        if (!port) return;
        if (!recording) {
            port.close();
            return;
        }
        const { fileName, isHls, downloadUrl } = recording;
        port.postMessage({ fileName, isHls, downloadUrl });
        port.onmessage = async ({ data: stream }) => {
            const writer = stream.getWriter();
            try {
                await downloadHlsVideo({
                    playlistUrl: downloadUrl,
                    fileName,
                    signal: new AbortController().signal,
                    onProgress: (progress) => port.postMessage({ progress }),
                    output: writer,
                });
                port.postMessage({ done: true });
            } catch (error) {
                port.postMessage({ error: error.message });
            } finally {
                port.close();
            }
        };
    });
}

async function downloadRecording(link, status) {
    const response = await fetch(link.href, { signal: AbortSignal.timeout(30000) });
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
    frame.src = player.href;
    let port;
    let output;
    let timer;
    let poll;
    try {
        const recording = await new Promise((resolve, reject) => {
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
        const { fileName, downloadUrl, isHls } = recording;
        if (!isHls) {
            await new Promise((resolve, reject) => GM_download({
                url: downloadUrl, name: fileName, saveAs: false,
                onload: resolve,
                onerror: (event) => reject(new Error(event.error || '浏览器下载失败')),
                ontimeout: () => reject(new Error('下载超时')),
            }));
            status.textContent = '下载完成';
            return;
        }

        // Keep the authenticated media requests in the player and write each chunk
        // in the directory tab, which owns the final browser download.
        output = await createHlsOutput(fileName, false);
        const { writable, readable } = new TransformStream();
        const sink = new WritableStream({
            write: (chunk) => output.write(chunk),
            close: () => output.close(),
        });
        const controller = new AbortController();
        const transfer = new Promise((resolve, reject) => {
            const resetTimeout = () => {
                clearTimeout(timer);
                timer = setTimeout(() => reject(new Error('播放器长时间无响应')), 300000);
            };
            resetTimeout();
            port.onmessage = ({ data }) => {
                resetTimeout();
                if (data.error) reject(new Error(data.error));
                else if (data.done) resolve();
                else if (data.progress) {
                    const { stage, completedSegments, totalSegments } = data.progress;
                    status.textContent = totalSegments ? `${stage} ${completedSegments}/${totalSegments}` : stage;
                }
            };
            port.postMessage(writable, [writable]);
        });
        const saving = readable.pipeTo(sink, { signal: controller.signal });
        try {
            await Promise.all([transfer, saving]);
        } finally {
            controller.abort();
            await saving.catch(() => {});
        }
        status.textContent = '已交给浏览器保存';
    } catch (error) {
        await output?.abort().catch(() => {});
        throw error;
    } finally {
        clearInterval(poll);
        clearTimeout(timer);
        port?.close();
        frame.remove();
    }
}

export function initializeRecordingDirectory() {
    if (location.origin !== courseOrigin || !location.pathname.endsWith('/videoList.action')) return;
    const mount = () => {
        const table = document.querySelector('#listContainer_datatable');
        if (!table) return;
        const entries = [];
        let busy = false;
        const all = document.createElement('input');
        all.type = 'checkbox';
        all.className = 'pku-recording-check';
        all.title = '全选本页';
        all.setAttribute('aria-label', all.title);
        const batch = document.createElement('button');
        batch.type = 'button';
        batch.className = 'pku-art-batch-download-btn pku-art-download-all-btn';
        batch.innerHTML = downloadIcon;
        batch.firstElementChild.setAttribute('aria-hidden', 'true');
        const caption = document.createElement('span');
        batch.append(caption);

        const refresh = () => {
            const count = entries.filter((entry) => entry.check.checked).length;
            all.checked = count === entries.length;
            all.indeterminate = count > 0 && count < entries.length;
            all.disabled = busy;
            batch.disabled = busy || count === 0;
            caption.textContent = count ? `下载选中（${count}）` : '下载选中';
            for (const { check, button } of entries) check.disabled = button.disabled = busy;
        };
        const run = async (items) => {
            if (busy) return;
            busy = true;
            refresh();
            try {
                for (const entry of items) entry.status.textContent = '等待下载';
                for (const { link, status, check } of items) {
                    delete status.dataset.state;
                    status.textContent = '正在读取录播…';
                    try {
                        await downloadRecording(link, status);
                        check.checked = false;
                    } catch (error) {
                        status.dataset.state = 'error';
                        status.textContent = `下载失败：${error.message}`;
                    }
                    refresh();
                }
            } finally {
                busy = false;
                refresh();
            }
        };
        for (const row of table.querySelectorAll('#listContainer_databody tr')) {
            const link = row.querySelector('a[href*="playVideo.action"]');
            if (!link || link.origin !== courseOrigin) continue;
            const check = document.createElement('input');
            check.type = 'checkbox';
            check.className = 'pku-recording-check';
            check.setAttribute('aria-label', '选择 ' + row.cells[0].innerText.trim());
            row.cells[0].prepend(check);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'pku-recording-download';
            button.textContent = '下载';
            const status = document.createElement('span');
            status.className = 'pku-recording-status';
            link.after(button, status);
            const entry = { link, check, button, status };
            entries.push(entry);
            button.onclick = () => run([entry]);
            check.onchange = refresh;
        }
        if (!entries.length) return;
        all.onchange = () => {
            for (const entry of entries) entry.check.checked = all.checked;
            refresh();
        };
        batch.onclick = () => run(entries.filter((entry) => entry.check.checked));
        const firstHeader = table.tHead?.rows[0]?.cells[0];
        if (firstHeader) firstHeader.prepend(all);
        else table.before(all);
        const title = document.querySelector('#pageTitleDiv');
        if (title) title.append(batch);
        else table.before(batch);
        refresh();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
}

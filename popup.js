(async () => {
  const status =
    document.getElementById('status') ||
    document.querySelector('h1') ||
    document.body.appendChild(document.createElement('div'));

  const formatThaiTranscript = (text) =>
    text
      // Join Thai characters separated by spaces or a single wrapped newline
      .replace(
        /([\u0E00-\u0E7F])(?:[^\S\r\n]+|[^\S\r\n]*\r?\n[^\S\r\n]*)(?=[\u0E00-\u0E7F])/g,
        '$1'
      )
      // Normalize repeated horizontal spaces and trim line endings
      .replace(/[^\S\r\n]{2,}/g, ' ')
      .replace(/[^\S\r\n]+$/gm, '')
      .trim();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url?.includes('medumore.org')) {
      status.textContent = 'Open a MedUMORE course video first.';
      return;
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        if (window === window.top) {
          const epParam = new URLSearchParams(location.search).get('ep');
          const activeNum = document
            .querySelector('[class*="multiVisualLearning_active"] [class*="multiVisualLearning_lessonNumber"]')
            ?.textContent?.replace(/\D+/g, '');
          return { ep: epParam || activeNum || '1' };
        }

        if (!location.hostname.includes('vimeo.com')) return null;

        // 1. Active <track> element
        const track = document.querySelector('track[kind="subtitles"][src], track[src*=".vtt"], track[src]');
        if (track?.src) {
          return { vttUrl: track.src, id: track.id || 'cc', srclang: track.srclang || 'sub', vimeo: true };
        }

        // 2. Performance resource entries
        const res = performance.getEntriesByType('resource').find(
          (r) => r.name.includes('captions.vimeo.com') || r.name.includes('.vtt')
        );
        if (res) {
          return { vttUrl: res.name, id: 'vimeo', srclang: 'sub', vimeo: true };
        }

        // 3. Embedded Vimeo config JSON
        for (const s of document.scripts) {
          const txt = s.textContent || '';
          if (!txt.includes('"text_tracks"')) continue;
          const m = txt.match(/"text_tracks"\s*:\s*(\[[^\]]*\])/);
          if (m) {
            try {
              const t = JSON.parse(m[1])[0];
              if (t?.url) {
                return {
                  vttUrl: new URL(t.url, location.origin).href,
                  id: `track-${t.id || 'vimeo'}`,
                  srclang: t.lang || 'sub',
                  vimeo: true
                };
              }
            } catch {}
          }
        }

        return { vttUrl: null, vimeo: true };
      }
    });

    const epNumber = results.find((r) => r.result?.ep)?.result.ep || '1';
    const foundTrack = results.find((r) => r.result?.vttUrl)?.result;
    const hasVimeo = results.some((r) => r.result?.vimeo);

    if (!foundTrack) {
      status.textContent = hasVimeo
        ? 'No captions loaded yet — click Play or CC on the video first.'
        : 'No Vimeo lecture found on this page.';
      return;
    }

    status.textContent = `Fetching ep${epNumber} captions...`;
    const res = await fetch(foundTrack.vttUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const vtt = await res.text();

    const rawText = vtt
      .replace(/^WEBVTT.*$/gm, '')
      .replace(/^\d+$/gm, '')
      .replace(/^(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}.*$/gm, '')
      .replace(/<[^>]+>/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join('\n');

    const plainText = formatThaiTranscript(rawText);

    const url = URL.createObjectURL(new Blob([plainText], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `ep${epNumber}_${foundTrack.id}_${foundTrack.srclang}.txt`;
    a.click();
    URL.revokeObjectURL(url);

    status.textContent = `Saved ep${epNumber} transcript!`;
  } catch (err) {
    status.textContent = `Error: ${err?.message || err}`;
  }
})();
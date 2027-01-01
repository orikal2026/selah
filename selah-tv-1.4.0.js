(function (boot, policy) { // EasyTube 1.4.0 for LG TVs. Made by tools/tv/build.js
const VERSION = "1.4.0";
// Until the room is there, the screen is dark, and YouTube's own opening is not seen.
const dark = new CSSStyleSheet();
dark.replaceSync('html, body { background: #0b0c10 !important; } body > :not(#selah) { visibility: hidden !important; }');
document.adoptedStyleSheets = [...document.adoptedStyleSheets, dark];
// The page of YouTube puts everything that was scrolled back to its start. It doesn't hear of ours.
window.addEventListener('scroll', (event) => event.target.closest?.('#selah') && event.stopImmediatePropagation(), true);
// If it was here first, it hears of them, but can't move them.
for (const name of ['scrollTop', 'scrollLeft']) {
  const real = Object.getOwnPropertyDescriptor(Element.prototype, name);
  Object.defineProperty(Element.prototype, name, { ...real, set(value) {
    if (window.event?.type !== 'scroll' || !this.closest('#selah')) real.set.call(this, value);
  } });
}
// The TV page would be answered in its own way. The rest of the code knows the answers of the web page.
function askAsWeb() {
  const context = window.ytcfg?.data_?.INNERTUBE_CONTEXT;
  if (!context) return null;
  const day = new Date(Date.now() - 4 * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '');
  return { ...context, client: { ...context.client, clientName: 'WEB', clientVersion: `2.${day}.01.00` } };
}
const trust = (text) => (policy ? policy.createHTML(text) : text);
Object.defineProperty(Element.prototype, 'selahHtml', { set(text) { this.innerHTML = trust(text); } });
// Runs inside the YouTube page, before its own code.
// The player learns which ads to show from the JSON that describes the video,
// so removing those fields means the ads never load.

(() => {
  const { parse, stringify } = JSON; // the originals, before they are wrapped below

  // YouTube's names for ads in the description of a video: adPlacements, adSlots, playerAds,
  // adBreakHeartbeatParams. By pattern, so that a new one of the family is caught too.
  const AD_FIELD = /^(ad|playerAd)(s$|[A-Z])/;
  const adFieldsOf = (response) => Object.keys(response).filter((name) => AD_FIELD.test(name));
  // Only lists count: adBreakHeartbeatParams is a text that is there without ads too.
  const hasAds = (response) =>
    adFieldsOf(response).some((name) => Array.isArray(response[name]) && response[name].length > 0);

  function removeAdFields(response) {
    if (!response || typeof response !== 'object') return false;
    const found = hasAds(response);
    for (const name of adFieldsOf(response)) delete response[name];
    return found;
  }

  // Videos we asked for without ads (see withNoAds). The server answers those
  // with an order to start muted, which the user never asked for.
  const requestedWithoutAds = new Set();

  function keepSound(response) {
    if (!requestedWithoutAds.has(response?.videoDetails?.videoId)) return;
    delete response.playerConfig?.audioConfig?.muteOnStart;
  }

  function removeShortsAds(data) {
    if (!Array.isArray(data.entries)) return false;
    const kept = data.entries.filter(
      (entry) => !entry?.command?.reelWatchEndpoint?.adClientParams?.isAd
    );
    if (kept.length === data.entries.length) return false;
    data.entries = kept;
    return true;
  }

  function clean(data) {
    if (!data || typeof data !== 'object') return data;
    try {
      let found = false;
      // Some endpoints return a list of responses instead of a single one.
      for (const item of Array.isArray(data) ? data.slice(0, 10) : [data]) {
        if (!item || typeof item !== 'object') continue;
        for (const response of [item, item.playerResponse]) {
          const hadAds = removeAdFields(response);
          if (hadAds) found = true;
          keepSound(response);
          checkAnswer(response, hadAds);
        }
        if (removeShortsAds(item)) found = true;
      }
      if (found) document.dispatchEvent(new CustomEvent('yt-adblock-blocked'));
    } catch {
      // Never break the page because of an unexpected shape.
    }
    return data;
  }

  // Removing the ads is not enough: once the server has planned an ad, it holds the video
  // back for about as long as the ad would have taken. So the request itself is changed,
  // and then the server plans no ads. YouTube changes things, so there is a list of ways
  // to do it ("methods"). The one in use is watched, and replaced when it stops working.
  const BUILT_IN = [
    { kind: 'params', value: 'eAFgAQ' },
    { kind: 'params', value: 'eAE=' },
  ];

  const DAY = 24 * 60 * 60 * 1000;
  const isTopPage = window === window.top;

  // --- What we know about the methods ---
  // { method: the one in use, extra: more of them from the public list, backupUntil }
  // Kept in localStorage because it is needed before the first request, and the
  // extension's own storage answers too late. content.js keeps the two in step.

  function readStored(key, fallback) {
    try {
      return parse(localStorage.getItem(key)) ?? fallback;
    } catch {
      return fallback; // storage is blocked, or not ours
    }
  }
  function store(key, value) {
    try {
      localStorage.setItem(key, stringify(value));
    } catch {
      // See above.
    }
  }

  const engine = () => readStored('ypl-engine', {});
  const tellExtension = (message) =>
    document.dispatchEvent(new CustomEvent('yt-adblock-engine', { detail: stringify(message) }));
  function changeEngine(changes) {
    const changed = { ...engine(), ...changes };
    store('ypl-engine', changed);
    tellExtension({ type: 'save', engine: changed });
  }

  const nameOf = ({ kind, value }) => `${kind}:${value}`;
  const currentMethod = () => engine().method ?? BUILT_IN[0];
  // Backup mode: no method works, so only the ads are removed. Still no ads, but some
  // videos wait a few seconds. After a day everything is tried again.
  const inBackupMode = () => (engine().backupUntil ?? 0) > Date.now();

  // --- Using a method ---

  // "params" is a base64 list of fields. YouTube may already have put its own there, such
  // as the language, so ours is added at the end instead of replacing them.
  function joinParams(params, ours) {
    const toBytes = (text) => atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    let bytes = toBytes(ours);
    try {
      if (params) bytes = toBytes(decodeURIComponent(params)) + bytes;
    } catch {
      // Not what we expected; then only ours.
    }
    return encodeURIComponent(btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_'));
  }

  // "body" is the whole request, "request" the part of it that asks for the video.
  function applyMethod(body, request, { kind, value }) {
    if (kind === 'params') request.params = joinParams(request.params, value);
    if (kind === 'screen') {
      // A copy, because the page uses the same context for its other requests.
      body.context = { ...body.context, client: { ...body.context?.client, clientScreen: value } };
    }
  }

  // --- Trying a method in the background ---

  let sample = null; // the last request for a video as YouTube wrote it, as text

  function sampleRequest() {
    if (sample) return parse(sample);
    const { INNERTUBE_CONTEXT: context, STS: signatureTimestamp } = window.ytcfg?.data_ ?? {};
    const videoId = document.querySelector('.html5-video-player')?.getVideoData?.().video_id;
    if (!context || !videoId || !signatureTimestamp) return null;
    const playbackContext = { contentPlaybackContext: { signatureTimestamp } };
    return parse(stringify({ context, videoId, playbackContext }));
  }

  // 'works', 'ignored' (ads are planned anyway), 'refused', or 'unknown'.
  // Without a method: asks the regular way.
  async function tryMethod(method) {
    const body = sampleRequest();
    if (!body) return 'unknown';
    if (method) applyMethod(body, body, method);
    try {
      const answer = await fetch('/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: stringify(body),
        signal: AbortSignal.timeout(8000),
      });
      const response = parse(await answer.text());
      const status = response.playabilityStatus?.status;
      if (status === 'OK') return hasAds(response) ? 'ignored' : 'works';
      return status === 'ERROR' || status === 'UNPLAYABLE' || answer.status === 400 ? 'refused' : 'unknown';
    } catch {
      return 'unknown'; // no connection
    }
  }

  function askForNewMethods() {
    return new Promise((resolve) => {
      const done = () => {
        document.removeEventListener('yt-adblock-methods', done);
        resolve();
      };
      document.addEventListener('yt-adblock-methods', done);
      setTimeout(done, 9000);
      tellExtension({ type: 'findMethods' });
    });
  }

  // If even a regular request is refused, the test says nothing about the methods.
  async function canAskRegularly() {
    const isFine = async () => ['works', 'ignored'].includes(await tryMethod(null));
    if (await isFine()) return true;
    if (!sample) return false;
    sample = null; // it may be too old by now; a new one is made instead
    return isFine();
  }

  // Called when the method in use seems broken. Returns what came out of it:
  // 'works' (false alarm), 'fixed', 'backup' or 'unknown'.
  let search = null;
  const findMethod = () => (search ??= searchMethod().finally(() => (search = null)));

  async function searchMethod() {
    const first = await tryMethod(currentMethod());
    if (first === 'works' || first === 'unknown') return first;
    if (first === 'refused' && !(await canAskRegularly())) return 'unknown';
    const tried = new Set([nameOf(currentMethod())]);
    for (const round of ['known', 'new']) {
      if (round === 'new') await askForNewMethods();
      for (const method of [...BUILT_IN, ...(engine().extra ?? [])]) {
        if (tried.has(nameOf(method))) continue;
        tried.add(nameOf(method));
        if ((await tryMethod(method)) !== 'works') continue;
        changeEngine({ method, backupUntil: 0, changedAt: Date.now() });
        return 'fixed';
      }
    }
    changeEngine({ backupUntil: Date.now() + DAY });
    return 'backup';
  }

  // --- Watching the answers to our requests ---

  let waitingFor = null; // { id, askedAt, since, wasHidden }: the last video we asked for
  const leaveAlone = new Set(readStored('ypl-leave-alone', [])); // videos to ask for the regular way

  function checkAnswer(response, hadAds) {
    const status = response?.playabilityStatus?.status;
    if (!waitingFor || !status) return;
    const id = response.videoDetails?.videoId; // refused requests come back without it
    if (id && id !== waitingFor.id) return;
    if (status === 'ERROR' || status === 'UNPLAYABLE') {
      investigate(waitingFor.id);
      waitingFor = null;
    } else if (status === 'OK' && id && !waitingFor.isAnswered) {
      waitingFor.isAnswered = true;
      waitingFor.hadAds = hadAds;
      if (!isTopPage) return;
      // Stored, because every video may be opened on a new page.
      const ignored = hadAds ? readStored('ypl-ignored', 0) + 1 : 0;
      store('ypl-ignored', ignored >= 2 ? 0 : ignored);
      if (ignored >= 2) findMethod();
    }
  }

  // Refused. Is it because of us, or is the video really unavailable? The regular page of
  // the video knows.
  const investigated = new Set();
  async function investigate(id) {
    if (!isTopPage || investigated.has(id)) return;
    investigated.add(id);
    const page = await fetch(`/watch?v=${encodeURIComponent(id)}`).then((answer) => answer.text(), () => '');
    if (page.match(/"playabilityStatus":\{"status":"(\w+)"/)?.[1] !== 'OK') return;
    const result = await findMethod();
    if (result === 'works' || result === 'unknown') {
      // The test can't explain it. If it happens again, better slow than refused.
      const isSecond = Date.now() - readStored('ypl-last-refused', 0) < DAY;
      store('ypl-last-refused', Date.now());
      if (isSecond) changeEngine({ backupUntil: Date.now() + DAY });
    }
    recover(id);
  }

  // Opens this one video the regular way, so that it surely plays.
  function recover(id) {
    if (leaveAlone.has(id)) return; // tried already; never go in circles
    leaveAlone.add(id);
    store('ypl-leave-alone', [...leaveAlone].slice(-20));
    const onItsPage = location.pathname === '/watch' && location.search.includes(id);
    if (onItsPage) setTimeout(() => location.reload(), 300); // content.js saves the change first
    else document.querySelector('.html5-video-player')?.loadVideoById?.(id);
  }

  // The other way to fail: the request is accepted, but the video never starts. One such
  // video can be a network problem. Two that start at once when asked for the regular way
  // are not.
  const HOUR = 60 * 60 * 1000;
  const STUCK_AFTER = 12_000;
  const STUCK_WITH_ADS = 40_000; // then the server makes us wait, and asking again starts that over
  const BUFFERING = 3;
  let retried = null; // { id, at }

  function watchStart() {
    if (!waitingFor && !retried) return;
    const player = document.querySelector('.html5-video-player');
    const video = player?.querySelector('video');
    if (!video) return;
    const id = player.getVideoData?.().video_id;
    const now = Date.now();
    const started = video.currentTime > 0.2;

    if (retried && id === retried.id && started) {
      if (now - retried.at < 30_000) {
        const isSecond = now - readStored('ypl-last-stuck', 0) < DAY;
        store('ypl-last-stuck', now);
        if (isSecond) changeEngine({ backupUntil: now + HOUR }); // a bad connection looks the same
      }
      retried = null;
    }

    if (!waitingFor) return;
    // Asked for ahead of time, while another video plays. Its wait begins once it is its turn.
    if (id !== waitingFor.id) return void (waitingFor.since = now);
    waitingFor.wasHidden ||= document.hidden;
    if (started) {
      if (!waitingFor.wasHidden) tellExtension({ type: 'start', ms: now - waitingFor.askedAt });
      waitingFor = null;
    } else if (document.hidden || !navigator.onLine || player.getPlayerState?.() !== BUFFERING) {
      waitingFor.since = now;
    } else if (now - waitingFor.since > (waitingFor.hadAds ? STUCK_WITH_ADS : STUCK_AFTER)) {
      waitingFor = null;
      leaveAlone.add(id);
      retried = { id, at: now };
      player.loadVideoById({ videoId: id, startSeconds: player.getCurrentTime?.() || 0 });
    }
  }
  if (isTopPage) setInterval(watchStart, 250);

  // --- Messages from the extension ---

  document.addEventListener('yt-adblock-set', ({ detail }) => {
    const message = parse(detail);
    if (message.engine) store('ypl-engine', message.engine);
    if (message.areMethodsNew) document.dispatchEvent(new CustomEvent('yt-adblock-methods'));
    if (message.adWasShown && isTopPage && !inBackupMode()) findMethod();
    // "Check now" in the menu
    if (message.check && isTopPage) {
      if (inBackupMode()) changeEngine({ backupUntil: 0 });
      findMethod().then((result) => tellExtension({ type: 'checked', result }));
    }
  });

  // Finds the player request inside a request body. Shorts are left out: they
  // use the same kind of request, but fail to load with the extra value.
  function findPlayerRequest(body) {
    // Moving between videos wraps the player request inside a bigger one.
    const request = body?.playerRequest ? body.watchNextRequest && body.playerRequest : body;
    const playback = request?.playbackContext?.contentPlaybackContext;
    if (!request?.videoId || !playback) return null;
    // The address bar may still show the previous page, so prefer the request's own URL.
    const url = playback.currentUrl ?? location.pathname;
    return url.startsWith('/shorts') ? null : request;
  }

  // The silent preview that plays when hovering over a thumbnail.
  const isPreview = (request) => Boolean(request.params?.startsWith('YAHIAQ'));

  const changedRequests = new WeakSet();

  JSON.stringify = new Proxy(JSON.stringify, {
    apply: (fn, self, args) => {
      const request = findPlayerRequest(args[0]);
      if (request && !changedRequests.has(request)) {
        if (isTopPage && !isPreview(request)) sample = stringify({ ...request, context: args[0].context });
        if (isPreview(request) || leaveAlone.has(request.videoId) || inBackupMode()) {
          requestedWithoutAds.delete(request.videoId); // previews should stay muted
        } else {
          changedRequests.add(request);
          requestedWithoutAds.add(request.videoId);
          const now = Date.now();
          waitingFor = { id: request.videoId, askedAt: now, since: now, wasHidden: document.hidden };
          applyMethod(args[0], request, currentMethod());
        }
      }
      return Reflect.apply(fn, self, args);
    },
  });

  // The first video on a page is chosen before we can ask for no ads. If it came
  // with ads, have the player request it again, this time through the hook above.
  function requestAgain(response) {
    const videoId = response.videoDetails?.videoId;
    if (!videoId || location.pathname !== '/watch' || inBackupMode() || leaveAlone.has(videoId)) return;
    // Links with a start time and half-watched videos can get stuck if they are
    // requested again, so they keep the short wait instead.
    if (response.playerConfig?.playbackStartConfig?.startSeconds > 0) return;

    const timer = setInterval(() => {
      const current = new URLSearchParams(location.search).get('v');
      if (current !== videoId) return clearInterval(timer);

      const player = document.querySelector('.html5-video-player');
      // A tab opened in the background must not start playing by itself.
      if (!player?.loadVideoById || document.hidden) return;

      clearInterval(timer);
      const started = player.querySelector('video')?.currentTime > 0.1;
      if (!started) player.loadVideoById(videoId);
    }, 20);
  }

  // Data loaded while browsing.
  JSON.parse = new Proxy(JSON.parse, {
    apply: (fn, self, args) => clean(Reflect.apply(fn, self, args)),
  });
  Response.prototype.json = new Proxy(Response.prototype.json, {
    apply: (fn, self, args) => Reflect.apply(fn, self, args).then(clean),
  });

  // Data embedded in the HTML of the first page.
  let initial;
  Object.defineProperty(window, 'ytInitialPlayerResponse', {
    configurable: true,
    enumerable: true,
    get: () => initial,
    set: (value) => {
      const hasAds = value?.adSlots?.length || value?.playerAds?.length;
      initial = clean(value);
      if (hasAds) requestAgain(value);
    },
  });
})();

;
// The sound path of the equalizer and the volume boost.
//
//   preamp > 6 filters > boost > [bass | everything else] > limiter > soft edge
//
// The bass is controlled separately, so a loud kick doesn't push the singer down.
// The limiter then keeps the total under the maximum, and the soft edge rounds the few
// peaks that are too fast for it, where a plain cut would crackle.

function buildSoundChain(context, frequencies) {
  const REACH = 4; // the soft edge accepts peaks of up to 4 times the maximum
  const LIMIT = -3; // dB; where the limiter starts to hold the sound back
  const LIFT = 2; // dB; added after the limiter when boosting, to use the space it left
  const last = frequencies.length - 1;
  const input = new GainNode(context);
  const output = new GainNode(context);
  const preamp = new GainNode(context);
  const filters = frequencies.map((frequency, index) => {
    const type = index === 0 ? 'lowshelf' : index === last ? 'highshelf' : 'peaking';
    return new BiquadFilterNode(context, { type, frequency: index === 0 ? 85 : frequency, Q: 0.8, gain: 0 });
  });
  const boost = new GainNode(context);

  // Two halves that add up to the original sound (Linkwitz-Riley, 4th order).
  const CROSSOVER = 150;
  const half = (type) => [0, 1].map(() => new BiquadFilterNode(context, { type, frequency: CROSSOVER, Q: -3.01 }));
  const [low, high] = [half('lowpass'), half('highpass')];
  const lowControl = new DynamicsCompressorNode(context, { attack: 0.012, release: 0.22, knee: 6 });
  const highControl = new DynamicsCompressorNode(context, { attack: 0.004, release: 0.16, knee: 6 });
  const lowLevel = new GainNode(context);
  const highLevel = new GainNode(context);

  const limiter = new DynamicsCompressorNode(context, { threshold: LIMIT, ratio: 20, attack: 0.001, release: 0.1, knee: 0 });
  const limiterLevel = new GainNode(context);
  const edge = new WaveShaperNode(context, { curve: softEdge(), oversample: '4x' });
  const processed = new GainNode(context, { gain: 0 });
  const untouched = new GainNode(context, { gain: 1 });

  const chain = (...nodes) => nodes.reduce((from, to) => from.connect(to));
  chain(input, preamp, ...filters, boost);
  chain(boost, ...low, lowControl, lowLevel, limiter);
  chain(boost, ...high, highControl, highLevel, limiter);
  chain(limiter, limiterLevel, edge, processed, output);
  chain(input, untouched, output);

  // Straight up to 80%, then bends and never reaches 100%.
  function softEdge() {
    const KNEE = 0.8;
    const TOP = 0.95;
    return Float32Array.from({ length: 8193 }, (_, index) => {
      const value = (index / 4096 - 1) * REACH;
      const size = Math.abs(value);
      const bent = size <= KNEE ? size : KNEE + (TOP - KNEE) * Math.tanh((size - KNEE) / (TOP - KNEE));
      return Math.sign(value) * bent;
    });
  }
  preamp.channelCountMode = 'max';

  // Browsers make a compressor's output louder by themselves. This undoes it, so that
  // only the boost decides the volume. (The formula is in the Web Audio standard.)
  function ownGain(threshold, ratio, knee) {
    const linear = (decibels) => 10 ** (decibels / 20);
    const full = threshold + knee + (0 - threshold - knee) / ratio - knee * (1 - 1 / ratio) * 0.5;
    return linear(-Math.min(0, full)) ** 0.6;
  }

  function control(node, level, [threshold, ratio, makeup], glide) {
    glide(node.threshold, threshold);
    glide(node.ratio, ratio);
    glide(level.gain, 10 ** (makeup / 20) / ownGain(threshold, ratio, node.knee.value));
  }

  const probe = Float32Array.from({ length: 60 }, (_, index) => 30 * (16000 / 30) ** (index / 59));
  function loudestGain(bands) {
    const total = new Float32Array(probe.length).fill(1);
    const [size, phase] = [new Float32Array(probe.length), new Float32Array(probe.length)];
    bands.forEach((gain, index) => {
      const { type, frequency, Q } = filters[index];
      new BiquadFilterNode(context, { type, frequency: frequency.value, Q: Q.value, gain }).getFrequencyResponse(probe, size, phase);
      size.forEach((value, at) => (total[at] *= value));
    });
    return 20 * Math.log10(Math.max(1, ...total));
  }

  function tune({ bands, volume, night, active }, glide) {
    glide(processed.gain, active ? 1 : 0);
    glide(untouched.gain, active ? 0 : 1);
    if (!active) return;
    // Half of what the equalizer adds is taken off everything first. That leaves room
    // for the raised notes, and the song still sounds as loud as before.
    glide(preamp.gain, 10 ** (-loudestGain(bands) / 2 / 20));
    bands.forEach((gain, index) => glide(filters[index].gain, gain));
    glide(boost.gain, volume / 100);
    control(lowControl, lowLevel, night ? [-34, 4, 9] : [-5, 4, 0], glide);
    control(highControl, highLevel, night ? [-32, 3.5, 10] : [-4, 2.5, 0], glide);
    const lift = LIFT * Math.min(1, (volume - 100) / 50); // comes in gradually, without a jump
    glide(limiterLevel.gain, 10 ** (lift / 20) / ownGain(LIMIT, 20, 0) / REACH);
  }

  return { input, output, tune };
}

;
// The last step of the sound, for songs that are raised above their own recording. It looks 5
// thousandths of a second ahead, finds the real peak also between two samples, and turns down in
// time and gently, both sides together. What is under the ceiling comes out as it went in.

function limiterWorklet() {
  const LOOK = 0.005; // seconds
  const TAPS = 12; // of the filter that finds what is between the samples
  // A windowed sinc, for the three points between every two samples
  const between = [0.25, 0.5, 0.75].map((part) => {
    const taps = Float64Array.from({ length: TAPS }, (_, i) => {
      const x = i - (TAPS / 2 - 1) - part;
      const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      return sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / (TAPS / 2 + 0.5)));
    });
    const sum = taps.reduce((all, tap) => all + tap, 0);
    return taps.map((tap) => tap / sum);
  });

  class Limiter extends AudioWorkletProcessor {
    static get parameterDescriptors() {
      return [{ name: 'gain', defaultValue: 1, minValue: 0, maxValue: 8 }, { name: 'ceiling', defaultValue: 100, minValue: 0.1, maxValue: 100, automationRate: 'k-rate' }];
    }
    constructor() {
      super();
      this.look = Math.round(LOOK * sampleRate);
      this.size = this.look + TAPS;
      this.lines = [new Float32Array(this.size), new Float32Array(this.size)];
      this.at = 0;
      this.count = 0;
      // The lowest gain of the time ahead, kept as a queue that only goes up
      this.lows = new Float64Array(this.look + 1);
      this.lowTimes = new Float64Array(this.look + 1);
      this.head = 0;
      this.held = 0;
      // Its average over the same time: it arrives exactly with the peak
      this.steps = new Float64Array(this.look).fill(1);
      this.sum = this.look;
      this.fast = 1;
      this.slow = 1;
      this.lowest = 1;
      const after = (seconds) => 1 - Math.exp(-1 / (seconds * sampleRate));
      [this.fastBack, this.slowDown, this.slowBack] = [after(0.07), after(0.25), after(0.9)];
      this.port.onmessage = () => {
        this.port.postMessage(20 * Math.log10(this.lowest));
        this.lowest = 1;
      };
    }
    process([input], [output], { gain, ceiling: [ceiling] }) {
      if (!input.length) return true;
      const { lines, size, look, lows, lowTimes, steps } = this;
      const room = look + 1;
      const middle = TAPS / 2;
      for (let i = 0; i < output[0].length; i++) {
        const amount = gain.length > 1 ? gain[i] : gain[0];
        let peak = 0;
        for (let side = 0; side < 2; side++) {
          const line = lines[side];
          line[this.at] = (input[side] ?? input[0])[i] * amount;
          if (ceiling > 50) continue;
          const own = Math.abs(line[(this.at - middle + size) % size]);
          if (own > peak) peak = own;
          for (let k = 0; k < 3; k++) {
            const taps = between[k];
            let value = 0;
            let place = this.at;
            for (let j = TAPS - 1; j >= 0; j--) {
              value += taps[j] * line[place];
              place = place ? place - 1 : size - 1;
            }
            if (value < 0) value = -value;
            if (value > peak) peak = value;
          }
        }
        const wanted = peak > ceiling ? ceiling / peak : 1;
        // the lowest one of the time ahead
        while (this.held && lows[(this.head + this.held - 1) % room] >= wanted) this.held--;
        const last = (this.head + this.held) % room;
        lows[last] = wanted;
        lowTimes[last] = this.count;
        this.held++;
        if (lowTimes[this.head] <= this.count - look) {
          this.head = (this.head + 1) % room;
          this.held--;
        }
        const low = lows[this.head];
        // Back up quickly after one hit, and slowly while the music stays loud: no pumping
        this.slow += (low - this.slow) * (low < this.slow ? this.slowDown : this.slowBack);
        this.fast = low < this.fast ? low : Math.min(low, this.fast + (Math.max(this.slow, this.fast) - this.fast) * this.fastBack + 1e-7);
        const step = this.count % look;
        this.sum += this.fast - steps[step];
        steps[step] = this.fast;
        const held = Math.min(1, this.sum / look);
        const now = held > 0.999999 ? 1 : held;
        if (now < this.lowest) this.lowest = now;
        const from = (this.at - look - middle + 2 * size + 1) % size;
        for (let side = 0; side < output.length; side++) output[side][i] = lines[side][from] * now;
        this.at = (this.at + 1) % size;
        this.count++;
      }
      return true;
    }
  }
  registerProcessor('easytube-limiter', Limiter);
}

;
// Pure text work for lyrics: guessing the song from a video title, choosing the best
// match, and reading the timed format ("[01:23.45] words").

const LyricsText = (() => {
  const NOISE =
    /official|video|audio|lyrics?|visuali[sz]er|remaster|\bprod\b|\bhd\b|\b4k\b|\bm\/?v\b|קליפ|רשמי|מילים|אודיו|וידאו|הפקה/i;

  const clean = (text) =>
    text
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '') // unseen marks of direction
      .replace(/[([{【][^)\]}】]*[)\]}】]/g, (part) => (NOISE.test(part) ? ' ' : part))
      .replace(/\s(?:ft|feat|featuring)\.?\s.*$/i, ' ')
      .replace(/\s*[|｜].*$/, ' ')
      .replace(/["“”״]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  // Only letters and digits, without accents, for comparing names.
  const simplify = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();

  function guessSong({ title, author }) {
    const channel = author.replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
    const [first, ...rest] = clean(title).split(/\s+[-–—]\s+/);
    return rest.length
      ? { artist: clean(first), track: clean(rest.join(' - ')) }
      : { artist: channel, track: first };
  }

  const similar = (a, b) => {
    const [x, y] = [simplify(a), simplify(b)];
    return Boolean(x && y) && (x === y || ` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `));
  };

  // Titles come as "artist - song" and also as "song - artist".
  function pickBest(results, { artist, track }, duration) {
    const fits = ({ track: t, artist: a }) =>
      (similar(t, track) && similar(a, artist)) || (similar(t, artist) && similar(a, track));
    const distance = (item) => (duration ? Math.abs(item.duration - duration) : 0);
    return (
      results
        .filter((item) => (item.synced || item.plain) && fits(item))
        .sort((a, b) => Boolean(b.synced) - Boolean(a.synced) || distance(a) - distance(b))[0] ?? null
    );
  }

  function parseSynced(text) {
    const lines = [];
    for (const row of text.split('\n')) {
      const stamps = [...row.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
      const words = row.replace(/\[[^\]]*\]/g, '').trim();
      for (const [, minutes, seconds] of stamps) {
        lines.push({ time: Number(minutes) * 60 + Number(seconds), words });
      }
    }
    return lines.sort((a, b) => a.time - b.time);
  }

  return { guessSong, pickBest, parseSynced, similar };
})();

;
// Reads new ways of asking for a video without ads out of uBlock Origin's public filter
// list. Only two kinds of short values are taken from it, and only if they look exactly
// as expected. Nothing from the list is ever run.

const METHOD_KINDS = {
  params: /^[A-Za-z0-9_-]{3,40}={0,2}$/, // a value for the request's "params"
  screen: /^[A-Z][A-Z_]{2,29}$/, // a value for "clientScreen"
};

const isMethod = (method) => Boolean(METHOD_KINDS[method?.kind]?.test(method.value));

function readMethods(text) {
  const found = new Map();
  for (const line of text.split('\n')) {
    // Lines with "!" in front are comments, among them methods that stopped working.
    if (!/^[\w.,-]*youtube\.com\S*##\+js\(/.test(line)) continue;
    for (const [, name, raw] of line.matchAll(/"(params|clientScreen)"\s*:\s*"([^"]{1,60})"/g)) {
      const method = { kind: name === 'params' ? 'params' : 'screen', value: raw.replace(/%3D/gi, '=') };
      if (isMethod(method)) found.set(`${method.kind}:${method.value}`, method);
    }
  }
  return [...found.values()].slice(0, 12);
}

;
// Shared by the page and the popup: which color leads in a picture.

// Hue of the picture in OKLCH, weighted towards its colorful parts. Null when gray.
function mainHue(paint, width, height) {
  const { data } = paint.getImageData(0, 0, width, height);
  let sumA = 0;
  let sumB = 0;
  let weights = 0;
  const linear = (value) => (value / 255) ** 2.2;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [linear(data[i]), linear(data[i + 1]), linear(data[i + 2])];
    const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b);
    const m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b);
    const s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
    const labA = 1.978 * l - 2.4286 * m + 0.4506 * s;
    const labB = 0.0259 * l + 0.7828 * m - 0.8087 * s;
    const weight = Math.hypot(labA, labB);
    sumA += labA * weight;
    sumB += labB * weight;
    weights += weight;
  }
  if (!weights || Math.hypot(sumA, sumB) / weights < 0.025) return null;
  return (Math.atan2(sumB, sumA) * 180) / Math.PI;
}

;
// Finds the words of a song inside the description of its video, where they sit between
// credits, links and phone numbers.

const wordsInDescription = (() => {
  const HEADER = /^[^\p{L}]*(?:ה?מילים(?: לשיר| השיר)?|מילות השיר|(?:["“].+["”]\s*|letra\s*\/\s*|song |full )?lyrics?(?:\s*\(\p{L}{2,8}\)|\s*\p{L}{2}|\s*[|/][^a-z]*)?|letra|paroles)[^\p{L}]*$/iu;
  const SECTION = /^[^\p{L}]*(?:פזמון|בית|גשר|מעבר|פתיחה|סיום|(?:pre|post)?[- ]?chorus|verse|bridge|intro|outro|hook|refrain)(?:[^\p{L}].*)?$/iu;
  const CAPTION = /:$|^[^\p{L}]*(?:צוות|קרדיטים|נגנים|קליפ|credits|about .*)[^\p{L}]*$/iu; // of what comes after the words
  const DATE = /^(?:\p{L}+ )?(?:\d{1,2}[./]){0,2}(?:19|20)\d\d$/u;
  const NUMBERED = /^\d+\s?[.)-]\s/; // a list of songs
  const NAME = /^\p{Lu}[\p{Ll}'’-]+(?: \p{Lu}[\p{Ll}'’.-]*){1,3}$/u; // of a person, perhaps
  const LINK = /https?:|www\.|\.(?:com|co\.il|net|org|me|to|ly)\b|\S@\S|(?:^|\s)[#@][\p{L}_]|[©℗®]|\d[\d-]{7,}|^\s*\d{1,2}:\d{2}|▬|^\s*tags\b|^\s*\/ |^\S*\s*\/\s?[\w.]+\s*$/iu;
  const ROLE =
    /מילים|לחן|עיבוד|הפק[הת]|מפיק|מיקס|מאסטר|מסטרינג|בימוי|במאי|צילום|צלם|עריכה|עורך|עיצוב|גרפי|ניהול|מנהל|ייצוג|יחסי ציבור|יח["״]?צ|הופעות|הפצה|זכויות|קרדיט|גיטר|קלידים|תכנות|תופים|פסנתר|כינור|חצוצר|נשיפה|מיתר|נגנים|תזמורת|קולות|ביקרתם|האתר|סטיילינג|איפור|תאורה|תסריט|תודה (?:מיוחדת|גדולה|ענקית)|תודות|האלבום|להאזנה|לרכישת|להורדה|הסטרימינג|שירותי המוזיקה|אינסטגרם|פייסבוק|טיקטוק|ערוץ|הירשמו|ספוטיפיי?|הוקלט|אולפן|written|produce|composer|lyricist|mix(?:ed|ing)|master|director|directed|editor|guitar|drums|vocals|musicians|crew|connect with|keyboards|programming|publish|record|label|management|booking|subscribe|follow|stream|download|listen|official|album|instagram|facebook|tiktok|twitter|youtube|spotify|copyright|rights reserved|released|video|photo|artwork|available|playlist|tickets/iu;

  // Above zero for a line that is sung, below zero for one that is not.
  function weigh(line) {
    const text = line.trim();
    if (!text || SECTION.test(text) || /^[[(].*[\])]$/.test(text)) return 0;
    if (!/\p{L}/u.test(text)) return -2;
    if (LINK.test(text)) return -9;
    if (DATE.test(text) || NUMBERED.test(text)) return -3;
    const [, label] = text.match(/^(.{2,45}?)\s*(?::|\s[-–—]\s|\s[-–—]|[-–—]\s)\s*\S/u) ?? [];
    if (label && ROLE.test(label)) return -9;
    if (text.length > 100) return -5;
    if (NAME.test(text)) return 0;
    if (ROLE.test(text)) return text.includes(':') ? -6 : -1.5;
    if (/^[^:]{2,30}:\s*\S/u.test(text)) return -3;
    return label ? -0.5 : 1;
  }
  const isSung = (row) => weigh(row) > 0;
  const isLatin = (row) => !/[^\p{Script=Latin}\P{L}]/u.test(row);

  // The part with the highest sum. Words that come after a title of their own win.
  function bestPart(rows) {
    let best = { sum: 0 };
    let sum = 0;
    let from = 0;
    let bonus = 0;
    let areCredits = false; // the names under a title like "Musicians:"
    rows.forEach((row, i) => {
      const isTitle = /:\s*$/.test(row) && ROLE.test(row);
      const isName = row.trim() && row.trim().split(/\s+/).length < 4;
      areCredits = !HEADER.test(row) && (isTitle || (areCredits && isName));
      if (HEADER.test(row)) [sum, from, bonus] = [0, i + 1, 12];
      else {
        sum += areCredits ? Math.min(-3, weigh(row)) : weigh(row);
        if (sum < 0 || (sum === 0 && !bonus)) [sum, from, bonus] = [0, i + 1, sum < -5 ? 0 : bonus];
        if (sum + bonus > best.sum) best = { sum: sum + bonus, from, to: i + 1 };
      }
    });
    return best.to ? rows.slice(best.from, best.to) : [];
  }

  // Some add a translation, or the same words in English letters. The original is enough.
  function original(rows, title) {
    const part = bestPart(rows);
    const sung = part.filter(isSung);
    const latin = sung.filter(isLatin).length;
    const changes = sung.filter((row, i) => i && isLatin(row) !== isLatin(sung[i - 1])).length;
    if (latin < 0.35 * sung.length || (latin < sung.length && changes > 2)) return part; // or a song in two languages
    const other = bestPart(rows.map((row) => (isLatin(row) && isSung(row) ? '***' : row)));
    if (other.filter(isSung).length >= 0.4 * latin) return other;
    return latin === sung.length && !isLatin(title) ? [] : part;
  }

  return ({ text, title, length }) => {
    if (length > 12 * 60) return null; // many songs, or a whole show
    const rows = text.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').split(/\r?\n/);
    const lines = original(rows, title)
      .map((row) => row.replace(/^[\s/]+|\s+$/g, ''))
      .filter((row) => !row || (/\p{L}/u.test(row) && weigh(row) > -6 && !/^\[.*\]$/.test(row)))
      .filter((row, i, all) => row || (i && all[i - 1]));
    while (lines.length && (!lines.at(-1) || CAPTION.test(lines.at(-1)))) lines.pop();
    return lines.filter(isSung).length >= 8 ? lines : null;
  };
})();

;
// Runs inside the YouTube page: leaves only the video on it, obeys our window and tells it
// what happens.

(() => {
  if (window !== window.top) return;
  const isOnTv = true; // tools/tv/build.js
  const say = (type, data) =>
    document.dispatchEvent(new CustomEvent('hadar-say', { detail: JSON.stringify({ type, ...data }) }));
  const getPlayer = () => document.querySelector('.html5-video-player');
  const getVideo = () => (document.querySelector('#tv-player video') ?? getPlayer()?.querySelector('video'));

  // --- Only the video is seen ---

  const style = new CSSStyleSheet();
  style.replaceSync(`
    html, body { overflow: hidden !important; background: #000 !important; }
    body * { visibility: hidden !important; animation: none !important; }
    #masthead-container, #guide, #below, #secondary, #comments, tp-yt-app-drawer, ytd-miniplayer, ytd-popup-container,
    ytd-browse, #chat { display: none !important; }
    #movie_player { position: fixed !important; inset: 0 !important; z-index: 99999 !important; width: 100vw !important; height: 100vh !important; }
    #movie_player .html5-video-container { width: 100% !important; height: 100% !important; }
    #movie_player video { visibility: visible !important; inset: 0 !important; width: 100% !important; height: 100% !important; object-fit: contain !important; }
  `);
  

  // While nobody sees the window (see rest in main.js), songs come with a small picture: the
  // beginning of one in 4K is 70 MB at once, which a game over the network feels.
  const SMALL = 720;
  let best = 1080;
  let isUnseen = false;
  const small = new Set(); // songs that came with it
  function noteSize(id) {
    isUnseen ? small.add(id) : small.delete(id);
  }
  const NAMES = { 720: 'hd720', 1080: 'hd1080', 2160: 'hd2160' };
  // What was brought already is shown to its end, and the large picture follows it. To ask only for
  // the large one would throw the song out and open it again, and that is heard.
  const sharpen = () => best > SMALL && getPlayer()?.setPlaybackQualityRange?.(NAMES[SMALL], NAMES[best]);

  // The player reads its quality from here, so every song starts right away with it.
  function setQuality(quality) {
    try {
      const data = JSON.stringify({ quality, previousQuality: quality });
      const creation = Date.now();
      localStorage.setItem('yt-player-quality', JSON.stringify({ data, creation, expiration: creation + 31e9 }));
    } catch {
      // Then YouTube chooses.
    }
  }

  // --- Opening with the last song, without playing it ---

  let isHeld = true;
  const hold = (on) => {
    isHeld = on;
    sessionStorage.setItem('hadar-hold', on ? '1' : '0');
  };
  hold(isHeld);
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function () {
    return isHeld ? Promise.reject(new DOMException('Not yet', 'NotAllowedError')) : play.call(this);
  };

  // Up to 1.3.16 a song that was prepared long before could be taken for a stuck one, and then a whole
  // day of songs came the slow way. Whoever is in such a day gets out of it, once.
  try {
    if (!localStorage.getItem('hadar-guard')) {
      const engine = JSON.parse(localStorage.getItem('ypl-engine') ?? '{}');
      localStorage.setItem('ypl-engine', JSON.stringify({ ...engine, backupUntil: 0 }));
      localStorage.removeItem('ypl-last-stuck');
      localStorage.setItem('hadar-guard', '1');
    }
  } catch {
    // Then it ends by itself.
  }

  // --- Songs ---

  let continueFrom = JSON.parse(sessionStorage.getItem('hadar-at') ?? 'null'); // after a new page: { id, at }
  sessionStorage.removeItem('hadar-at');
  let wanted = null; // { id, at }
  let isMeantToPlay = false; // what the listener asked for last
  // The player can bring the beginning of another song while this one plays.
  let prepared = '';
  function prepare({ id, at }) {
    if (!id || id === prepared || id === wanted?.id) return;
    prepared = id;
    noteSize(id);
    try {
      getPlayer()?.preloadVideoByPlayerVars?.(at ? { videoId: id, startSeconds: at, start: at } : { videoId: id }, 1, at || NaN, '', '');
    } catch {
      // Then it is brought when it is asked for.
    }
  }
  // Until the picture moves, it is looked at more often than usual.
  let watchClosely;
  function untilItMoves(id) {
    clearInterval(watchClosely);
    const until = performance.now() + 6000;
    watchClosely = setInterval(() => {
      const video = getVideo();
      const isThere = getPlayer()?.getVideoData?.().video_id === id && video && !video.paused && video.readyState > 2 && video.currentTime > 0.05;
      if (!isThere && performance.now() < until) return;
      clearInterval(watchClosely);
      if (isThere) look();
    }, 40);
  }
  function load(id, at = 0, isOn = true) {
    if (id !== prepared) noteSize(id);
    wanted = { id, at };
    isMeantToPlay = isOn;
    hold(false);
    untilItMoves(id);
    const player = getPlayer();
    if (player?.loadVideoById) {
      player.loadVideoById({ videoId: id, startSeconds: at });
      if (!isOn) player.pauseVideo();
    } else {
      setTimeout(() => wanted?.id === id && load(id, at), 300);
    }
  }

  const find = (data, name, found = []) => {
    if (Array.isArray(data)) {
      for (const one of data) if (one !== null && typeof one === 'object') find(one, name, found);
    } else if (data && typeof data === 'object') {
      // The answers have many thousand parts, so nothing is made for each of them.
      for (const key in data) {
        const value = data[key];
        if (key === name) found.push(value);
        else if (value !== null && typeof value === 'object') find(value, name, found);
      }
    }
    return found;
  };
  // A page that has just opened doesn't know yet how to ask.
  async function canAsk() {
    for (let i = 0; i < 60 && !askAsWeb(); i++) await new Promise((done) => setTimeout(done, 100));
  }
  async function ask(endpoint, request, only) {
    await canAsk();
    const response = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(only && { 'x-goog-fieldmask': only }) },
      body: JSON.stringify({ context: askAsWeb(), ...request }), // may bring its own context
      signal: AbortSignal.timeout(10_000),
    });
    return response.json();
  }
  // An answer has up to 3 MB, of which a few KB are for us, and a TV stands still while it reads all of it.
  // So only those parts are asked for. If nothing is in them YouTube has moved them, and all of it is read.
  const SONG_PARTS = 'videoId,title,ownerText,shortBylineText,longBylineText,lengthText';
  const LOCKUP = 'lockupViewModel(contentId,contentType,metadata.lockupMetadataViewModel(title.content,metadata.contentMetadataViewModel.metadataRows.metadataParts.text.content),contentImage.thumbnailViewModel.overlays)';
  const VIDEO_PARTS = `videoRenderer(${SONG_PARTS},viewCountText,publishedTimeText,badges),${LOCKUP}`;
  const MORE = 'continuationItemRenderer';
  const FOUND = `itemSectionRenderer.contents(${VIDEO_PARTS}),${MORE}`;
  const PANEL = 'playlistPanelVideoRenderer(videoId,title,shortBylineText,longBylineText,lengthText)'; // a name that a part doesn't know is refused
  const LINE = 'musicResponsiveListItemRenderer(flexColumns,fixedColumns,playlistItemData)';
  const LINES = `sectionListRenderer.contents(musicPlaylistShelfRenderer.contents.${LINE},musicShelfRenderer.contents.${LINE})`;
  const CARD = 'musicTwoRowItemRenderer.navigationEndpoint(watchEndpoint.videoId,browseEndpoint.browseId)';
  const GRID = `contents(richItemRenderer.content(${VIDEO_PARTS}),${MORE})`;
  const PARTS = {
    search: `contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents(${FOUND}),onResponseReceivedCommands.appendContinuationItemsAction.continuationItems(${FOUND})`,
    mix: `contents.twoColumnWatchNextResults.playlist.playlist.contents.${PANEL}`,
    queue: `queueDatas.content(${PANEL},playlistPanelVideoWrapperRenderer(primaryRenderer.${PANEL},counterpart.counterpartRenderer.${PANEL}))`,
    near: `contents.twoColumnWatchNextResults.secondaryResults.secondaryResults.results(${LOCKUP},itemSectionRenderer.contents.${LOCKUP})`,
    genre: `contents.singleColumnBrowseResultsRenderer.tabs.tabRenderer.content.sectionListRenderer.contents(musicCarouselShelfRenderer.contents.${CARD},gridRenderer.items.${CARD})`,
    lines: `contents(singleColumnBrowseResultsRenderer.tabs.tabRenderer.content.${LINES},twoColumnBrowseResultsRenderer(secondaryContents.${LINES},tabs.tabRenderer.content.${LINES}))`,
    channel: `header,metadata,contents.twoColumnBrowseResultsRenderer.tabs.tabRenderer.content.richGridRenderer(header,${GRID}),onResponseReceivedActions(appendContinuationItemsAction.continuationItems(richItemRenderer.content(${VIDEO_PARTS}),${MORE}),reloadContinuationItemsCommand.continuationItems(richItemRenderer.content(${VIDEO_PARTS}),${MORE}))`,
  };
  const isMoved = new Set();
  const LISTED = ['videoRenderer', 'lockupViewModel', 'playlistPanelVideoRenderer', 'musicResponsiveListItemRenderer', 'musicTwoRowItemRenderer'];
  const hasAny = (data) => LISTED.some((name) => find(data, name).length);
  async function askPart(part, endpoint, request) {
    if (!isMoved.has(part)) {
      const data = await ask(endpoint, request, PARTS[part]).catch(() => null);
      if (hasAny(data)) return data;
    }
    const all = await ask(endpoint, request);
    if (hasAny(all)) isMoved.add(part);
    return all;
  }
  const textOf = (text) => text?.simpleText ?? text?.runs?.map((run) => run.text).join('') ?? '';
  const secondsOf = (clock) => clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  const toSong = (item) => ({
    id: item.videoId,
    title: textOf(item.title),
    author: textOf(item.ownerText ?? item.shortBylineText ?? item.longBylineText),
    length: secondsOf(textOf(item.lengthText) || '0'),
  });
  // --- Words that YouTube itself has ---

  // The YouTube apps are told when every single word was said. The page often gets one time
  // for two whole lines, so it is asked only when the apps are not answered.
  const trackLists = new Map(); // id -> promise of the tracks
  async function askTracks(id) {
    for (const [name, version] of [['ANDROID', '20.10.38'], ['IOS', '20.10.4']]) {
      const { client } = musicContext(name, version);
      const answer = await ask('player', { context: { client: { ...client, androidSdkVersion: name === 'ANDROID' ? 30 : undefined } }, videoId: id }).catch(() => null);
      if (answer?.playabilityStatus?.status === 'OK') return answer.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
    }
    return null;
  }
  function tracksOf(id) {
    if (!trackLists.has(id)) {
      trackLists.set(id, askTracks(id).then((tracks) => tracks ?? (trackLists.delete(id), null)));
      if (trackLists.size > 30) trackLists.delete(trackLists.keys().next().value);
    }
    return trackLists.get(id);
  }
  async function eventsOf({ baseUrl }) {
    const address = new URL(baseUrl, location.origin);
    address.host = location.host;
    address.searchParams.set('fmt', 'json3');
    return (await fetch(address, { signal: AbortSignal.timeout(10_000) }).then((answer) => answer.json())).events ?? [];
  }
  const base = (code = '') => code.split('-')[0];
  // What a machine heard, and what people wrote in the same language
  function pickTracks(tracks) {
    // A cartoon in Hebrew was once taken for Italian. Such words are worse than none.
    const isHebrew = /[א-ת]/.test(getPlayer().getVideoData().title);
    const heard = tracks.filter(({ kind, languageCode }) => kind === 'asr' && (!isHebrew || ['iw', 'he', 'en', 'ar', 'ru'].includes(base(languageCode))));
    const voice = base(getPlayer().getAudioTrack?.()?.id?.split('.')[0]); // a video may have been dubbed
    const auto = heard.find(({ languageCode }) => base(languageCode) === voice) ?? heard[0];
    const written = tracks.filter(({ kind }) => kind !== 'asr');
    const spoken = base(auto?.languageCode);
    return { auto, own: written.find(({ languageCode }) => !spoken || base(languageCode) === spoken) };
  }
  async function saySubtitles({ id }) {
    const tracks = await tracksOf(id);
    if (!tracks) {
      const [written, heard] = [await captions(id, false).catch(() => null), await captions(id, true).catch(() => null)];
      const events = heard?.map(({ parts }) => ({ segs: parts.map(({ time, words }) => ({ utf8: `${words} `, tOffsetMs: time * 1000 })) }));
      return say('subtitles', { id, written, heard: events, isFine: Boolean(written || heard) });
    }
    const { auto, own } = pickTracks(tracks);
    const [heard, events] = await Promise.all([auto, own].map((track) => track && eventsOf(track).catch(() => null)));
    const written = events?.filter(({ segs }) => segs).map(({ tStartMs = 0, dDurationMs = 0, segs }) => ({
      time: tStartMs / 1000,
      end: (tStartMs + dDurationMs) / 1000,
      words: segs.map(({ utf8 }) => utf8).join(''),
    }));
    say('subtitles', { id, written: written?.length > 2 ? written : null, heard: heard ?? [], isFine: true });
  }

  async function captions(id, wantAuto) {
    const tracks = await tracksOf(id);
    if (!tracks) return askPlayer(id, wantAuto);
    const { auto, own } = pickTracks(tracks);
    const track = wantAuto ? auto : own;
    return track ? linesOf(await eventsOf(track), wantAuto) : null;
  }
  // The player knows how to ask for captions, so it asks and we read the same address.
  async function askPlayer(id, wantAuto) {
    const player = getPlayer();
    const about = player.getPlayerResponse?.();
    if (about?.videoDetails?.videoId === id && !about.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length) return null;
    player.loadModule?.('captions');
    let tracks = [];
    for (let i = 0; i < 12 && !tracks?.length; i++) {
      tracks = player.getOption?.('captions', 'tracklist', { includeAsr: true }) ?? [];
      if (!tracks.length) await new Promise((done) => setTimeout(done, 250));
    }
    const isAuto = (track) => track.kind === 'asr';
    const spoken = tracks.find(isAuto)?.languageCode; // a translation is of no use for singing along
    const track = wantAuto
      ? tracks.find(isAuto)
      : tracks.find((one) => !isAuto(one) && (!spoken || one.languageCode.split('-')[0] === spoken.split('-')[0]));
    if (!track) return null;
    // It may have asked for them by itself already, and then it doesn't ask again.
    const asked = () =>
      performance.getEntriesByType('resource').map(({ name }) => name)
        .find((name) => name.includes('/api/timedtext') && name.includes(`v=${id}`) && name.includes('kind=asr') === wantAuto);
    let address = asked();
    if (!address) performance.clearResourceTimings(); // there is room for a limited number
    for (let i = 0; i < 40 && !address; i++) {
      if (i && i % 10 === 0) player.setOption('captions', 'track', {}); // the first song may need to be asked again
      if (i % 10 === 0) player.setOption('captions', 'track', track);
      await new Promise((done) => setTimeout(done, 100));
      address = asked();
    }
    player.setOption('captions', 'track', {});
    if (!address) return null;
    const { events = [] } = await fetch(address).then((answer) => answer.json());
    return linesOf(events, wantAuto);
  }
  function linesOf(events, wantAuto) {
    const clean = (words) => words.replace(/\[[^\]]*\]|[♪♫]/g, ' ').replace(/\s+/g, ' ').trim();
    const lines = events
      .map(({ tStartMs, segs = [] }) => ({
        time: tStartMs / 1000,
        words: clean(segs.map(({ utf8 }) => utf8).join('')),
        parts: wantAuto ? segs.map(({ utf8, tOffsetMs = 0 }) => ({ time: (tStartMs + tOffsetMs) / 1000, words: clean(utf8) })) : undefined, // word by word
      }))
      .filter(({ words }) => words);
    return lines.length > 5 ? lines : null;
  }

  // YouTube Music has words too. Its page shows them, and its app also knows their times.
  function musicContext(clientName, clientVersion) {
    const { hl, gl, visitorData } = askAsWeb().client;
    return { client: { hl, gl, visitorData, clientName, clientVersion } };
  }
  const musicPage = () => musicContext('WEB_REMIX', '1.20261201.01.00');
  const wordsPageOf = async (id) =>
    find(await ask('next', { context: musicPage(), videoId: id, isAudioOnly: true }), 'browseId').find((name) => String(name).startsWith('MPLY'));

  async function musicTimes(id) {
    const page = await wordsPageOf(id);
    if (!page) return null;
    const rows = find(await ask('browse', { context: musicContext('ANDROID_MUSIC', '7.21.50'), browseId: page }), 'timedLyricsData')[0];
    if (!rows?.[0]?.cueRange) return null;
    return rows
      .map(({ lyricLine, cueRange }) => ({ time: Number(cueRange.startTimeMilliseconds) / 1000, words: lyricLine.replace(/[♪♫]/g, '').trim() }))
      .filter(({ words }) => words);
  }
  // Mostly they are kept with the song itself and not with its video.
  const ONLY_SONGS = 'EgWKAQIIAWoKEAkQBRAKEAMQBA==';
  async function songTimes(id, { track, artist, length, anyLength }) {
    const own = await musicTimes(id);
    if (own) return own;
    const items = find(await ask('search', { context: musicPage(), query: `${artist} ${track}`, params: ONLY_SONGS }), 'musicResponsiveListItemRenderer');
    const songs = items.map((item) => {
      const texts = find(item, 'text').map(textOf).filter(Boolean);
      return { id: find(item, 'videoId')[0], title: texts[0] ?? '', length: secondsOf(texts.join(' ').match(/\b\d+:\d\d\b/g)?.at(-1) ?? '0') };
    });
    const same = songs.filter((song) => song.id && (anyLength || Math.abs(song.length - length) <= 3) && LyricsText.similar(song.title, track));
    for (const song of same.slice(0, 2)) {
      const times = await musicTimes(song.id);
      if (times) return times;
    }
    return null;
  }

  async function musicWords(id) {
    const page = await wordsPageOf(id);
    if (!page) return null;
    const context = musicPage();
    const text = textOf(find(await ask('browse', { context, browseId: page }), 'musicDescriptionShelfRenderer')[0]?.description);
    return text ? text.split(/\r?\n/).map((words) => ({ words })) : null;
  }

  // Many artists write the words under the video. Without times.
  async function describedWords(id) {
    const { videoDetails } = getPlayer().getPlayerResponse?.() ?? {};
    if (videoDetails?.videoId !== id) return null;
    const { shortDescription: text, title, lengthSeconds } = videoDetails;
    return wordsInDescription({ text: text ?? '', title, length: Number(lengthSeconds) })?.map((words) => ({ words })) ?? null;
  }

  async function sayWords({ id, kind, song }) {
    const work = { exact: () => captions(id, false), auto: () => captions(id, true), described: () => describedWords(id), song: () => songTimes(id, song), plain: () => musicWords(id) }[kind];
    say('words', { id, kind, lines: await work().catch(() => null) });
  }

  const ONLY_VIDEOS = 'EgIQAQ==';

  const listedIn = (data) => find(data, 'videoRenderer').map((item) => ({ ...toSong(item), ago: agoOf(textOf(item.publishedTimeText)) })).filter(({ id, length }) => id && length);
  const videosOf = async (query) => listedIn(await askPart('search', 'search', { query, params: ONLY_VIDEOS }));

  // What YouTube Music keeps apart: songs, clips, albums and artists. It is asked in the
  // language of the name, or Coldplay would be written in Hebrew letters.
  const KIND_PARAMS = { songs: 'EgWKAQIIAWoKEAkQBRAKEAMQBA==', clips: 'EgWKAQIQAWoKEAkQChAFEAMQBA==', albums: 'EgWKAQIYAWoKEAkQChAFEAMQBA==', artists: 'EgWKAQIgAWoKEAkQBRAKEAMQBA==' };
  const isHebrew = (text) => /[\u05d0-\u05ea]/.test(text);
  function musicIn(name) {
    const { client } = musicPage();
    return { client: { ...client, hl: isHebrew(name) ? 'iw' : 'en' } };
  }
  // The songs of Israeli artists often come with the name in English, and their page in Hebrew.
  const artistNames = new Map(); // id of the artist -> the name in Hebrew
  const learnName = (id, name) => id && isHebrew(name) && artistNames.set(id, name);
  function columnsOf(item) {
    const columns = (item.flexColumns ?? []).map((part) => part.musicResponsiveListItemFlexColumnRenderer?.text);
    const title = textOf(columns[0]);
    const nameOf = (run) => (isHebrew(title) && artistNames.get(run.navigationEndpoint?.browseEndpoint?.browseId)) || run.text;
    return columns.map((column) => column?.runs?.map(nameOf).join('') ?? textOf(column));
  }
  // "1.61M", when that many listen to the artist in a month
  const audienceOf = (text) => (/צופים|מאזינים|audience|listeners/i.test(text) ? /\d[\d.,]*\s?[KMB]?/.exec(text)?.[0] ?? '' : '');
  const typeOf = (text) => (/^(single|סינגל)/i.test(text) ? 'single' : /EP|אלבום קצר|מיני/i.test(text) ? 'ep' : 'album');
  const partsOf = (text) => text.split(' • ').map((part) => part.trim()).filter(Boolean);
  const isTime = (text) => /^\d+(:\d\d)+$/.test(text);
  // The pictures come in any size that is asked for.
  const pictureOf = (data, size = 240) => (find(data, 'thumbnails')[0]?.at(-1)?.url ?? '').replace(/=w\d+-h\d+/, `=w${size}-h${size}`);
  function foundSong(item) {
    const [title = '', about = ''] = columnsOf(item);
    const parts = partsOf(about);
    return musicSong({ id: item.playlistItemData?.videoId ?? find(item, 'videoId')[0], title, author: parts[0] ?? '', length: secondsOf(parts.find(isTime) ?? '0') });
  }
  function foundPage(page, item) {
    const [name = '', about = ''] = columnsOf(item);
    const parts = partsOf(about);
    const id = item.navigationEndpoint?.browseEndpoint?.browseId;
    if (page === 'artist') learnName(id, name);
    return { page, id, name, picture: pictureOf(item), ...(page === 'artist' ? { audience: audienceOf(about) } : { form: typeOf(parts[0] ?? ''), about: parts.slice(1).join(' · ') }) };
  }
  const LIVE = /\blive\b|concert|unplugged|tiny desk|session|לייב|הופעה|בהופעה|מופע|קיסריה|היכל/i;
  const NOT_THEM = /karaoke|קריוקי|cover|קאבר|קאוור|tutorial|reaction|playback|פלייבק/i;
  // What stands at the end of an answer, and brings what comes after it
  const nextOf = (data) => find(find(data, 'continuationItemRenderer'), 'token')[0] ?? '';
  const searchVideos = (request) => askPart('search', 'search', { context: asWritten(), ...request }).then((data) => ({ songs: videosIn(data, 60, 86_400).map((video) => ({ ...plainVideo(video), ago: video.ago })), next: nextOf(data) }));
  // YouTube doesn't put a search in order by date any more, but it still knows what is before a day and after it. So it is
  // asked for several such times at once, and what comes is put in order here.
  async function searchByDate(text, kind, sort) {
    const dayAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const times = sort === 'new' ? [7, 31, 366].map((days) => `after:${dayAgo(days)}`) : [2008, 2011, 2015, 2019].map((year) => `before:${year}-01-01`);
    const read = (data) => (kind === 'videos' ? videosIn(data, 60, 86_400).map((video) => ({ ...plainVideo(video), ago: video.ago })) : listedIn(data).map((song) => ({ ...song, author: madeBy(song.author) })));
    const lists = await Promise.all(['', ...times].map((time) => askPart('search', 'search', { query: `${text}${kind === 'live' ? ' live' : ''} ${time}`.trim(), params: ONLY_VIDEOS, context: asWritten() }).then(read, () => null)));
    if (!lists.some(Boolean)) return null;
    const all = [...new Map(lists.flatMap((list) => list ?? []).map((song) => [song.id, song])).values()].filter(({ ago, title }) => ago !== undefined && (kind !== 'live' || (LIVE.test(title) && !NOT_THEM.test(title))));
    // Where little is found, YouTube adds what has nothing to do with it, and in this order that would come first.
    const words = text.toLowerCase().split(/\s+/).filter((word) => word.length > 1);
    const partIn = ({ title, author }) => words.filter((word) => `${title} ${author}`.toLowerCase().includes(word)).length / (words.length || 1);
    const fitting = [1, 0.5].map((least) => all.filter((song) => partIn(song) >= least)).find(({ length }) => length > 9) ?? all.filter((song) => partIn(song) >= 0.5);
    return (fitting.length ? fitting : all).sort((a, b) => (sort === 'new' ? a.ago - b.ago : b.ago - a.ago));
  }
  // Every channel of YouTube, also of those who make no music
  function foundChannel(item) {
    const audience = [item.subscriberCountText, item.videoCountText].map(textOf).find((text) => /áskrif/.test(text)) ?? '';
    const picture = (item.thumbnail?.thumbnails?.at(-1)?.url ?? '').replace(/^\/\//, 'https://').replace(/=s\d+/, '=s240');
    return { page: 'channel', id: item.channelId, name: clean(textOf(item.title)), followers: countOf(audience), picture };
  }
  const channelsNamed = async (text) => find(await ask('search', { context: asWritten(), query: text, params: 'EgIQAg==' }), 'channelRenderer').map(foundChannel).filter(({ id }) => id);
  const bare = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  async function whoIs(text) {
    const [artist, channels] = await Promise.all([artistNamed(text).catch(() => null), channelsNamed(text).catch(() => [])]);
    const channel = channels.find(({ name, followers }) => followers >= 500 && bare(name) === bare(text)) ?? null;
    // There are artists by the name of nearly everybody. One that nobody listens to doesn't hide a large channel.
    return artist && (artist.audience || !channel || channel.followers < 100_000) ? artist : channel;
  }
  async function searchKind(text, kind) {
    if (kind === 'videos') return searchVideos({ query: text, params: ONLY_VIDEOS });
    if (kind === 'artists') {
      const [artists, channels] = await Promise.all([ask('search', { context: musicIn(text), query: text, params: KIND_PARAMS.artists }).then((data) => find(data, 'musicResponsiveListItemRenderer').map((item) => foundPage('artist', item)), () => []), channelsNamed(text)]);
      const known = new Set(artists.filter(({ audience }) => audience).map(({ name }) => bare(name)));
      const all = [...artists.filter(({ id }) => id), ...channels.filter(({ name }) => !known.has(bare(name)))];
      const isIt = ({ name, audience, followers = 0 }) => (bare(name) === bare(text) && (audience || followers >= 500) ? 0 : 1);
      return all.sort((a, b) => isIt(a) - isIt(b)); // the one that was typed comes first
    }
    if (kind === 'live') {
      const lists = await Promise.all([`${text} live`, `${text} ${isHebrew(text) ? 'הופעה חיה' : 'concert'}`].map(videosOf));
      const songs = new Map(lists.flatMap((list) => list.map((song, i) => [i, song])).sort(([a], [b]) => a - b).map(([, song]) => [song.id, song]));
      return [...songs.values()].filter(({ title }) => LIVE.test(title) && !NOT_THEM.test(title));
    }
    const items = find(await ask('search', { context: musicIn(text), query: text, params: KIND_PARAMS[kind] }), 'musicResponsiveListItemRenderer');
    if (kind === 'albums') return items.map((item) => foundPage('album', item)).filter(({ id }) => id);
    const songs = items.map(foundSong).filter(({ id, length }) => id && length);
    return kind === 'clips' ? songs.filter(({ title, length }) => length < 900 && !NOT_THEM.test(title)) : songs;
  }
  // Whether the words are the name of an artist: then YouTube Music puts the artist first.
  async function artistNamed(text) {
    const card = find(await ask('search', { context: musicIn(text), query: text }), 'musicCardShelfRenderer')[0];
    const id = find(card?.title, 'browseId')[0];
    if (!id || !find(card.title, 'pageType').includes('MUSIC_PAGE_TYPE_ARTIST')) return null;
    learnName(id, textOf(card.title));
    return { page: 'artist', id, name: textOf(card.title), audience: audienceOf(textOf(card.subtitle)), picture: pictureOf(card) };
  }
  async function search({ text, purpose, kind = 'all', sort = '' }) {
    await canAsk();
    if (sort) return say('results', { text, kind, sort, songs: await searchByDate(text, kind, sort).catch(() => null) });
    if (kind !== 'all') {
      const answer = await searchKind(text, kind).catch(() => null);
      return say('results', { text, kind, ...(answer?.songs ? answer : { songs: answer }) });
    }
    // The songs don't wait long for the artist.
    const artist = purpose ? null : whoIs(text).catch(() => null);
    const data = await askPart('search', 'search', { query: text, params: ONLY_VIDEOS }).catch(() => null);
    const songs = data && listedIn(data);
    const soon = songs && (await Promise.race([artist, new Promise((done) => setTimeout(() => done(null), 900))]));
    say('results', { text, kind, songs, next: purpose || !data ? '' : nextOf(data), purpose, artist: soon });
    if (!purpose && songs && !soon) artist.then((late) => late && say('who', { text, artist: late }));
  }

  // What comes after the results that are there already, in the same search
  async function searchOn({ text, kind, next }) {
    const more = kind === 'videos' ? searchVideos({ continuation: next }) : askPart('search', 'search', { continuation: next }).then((data) => ({ songs: listedIn(data), next: nextOf(data) }));
    say('moreResults', { text, kind, ...(await more.catch(() => ({ songs: [], next: '' }))) });
  }

  // --- The page of an artist, of a channel, of an album, and of a longer list ---

  const SHELVES = { albums: /^(Albums|אלבומים)$/i, singles: /^(Singles|סינגלים)/i, clips: /^(Videos|סרטונים|קליפים)$/i, live: /^(Live performances|הופעות חיות)$/i };
  function tileOf({ musicTwoRowItemRenderer: item }) {
    if (!item) return null;
    const { watchEndpoint, browseEndpoint } = item.navigationEndpoint ?? {};
    const id = watchEndpoint?.videoId ?? browseEndpoint?.browseId ?? '';
    const page = /^MPRE/.test(id) ? 'album' : /^UC/.test(id) ? 'artist' : '';
    return { id, page, isVideo: Boolean(watchEndpoint), name: textOf(item.title), picture: pictureOf(item, 400), ...(page === 'artist' ? { audience: audienceOf(textOf(item.subtitle)) } : { about: partsOf(textOf(item.subtitle)).at(-1) ?? '' }) };
  }
  async function withLengths(videoIds, context) {
    if (!videoIds.length) return [];
    const queue = await askPart('queue', 'music/get_queue', { context, videoIds });
    return find(queue, 'playlistPanelVideoRenderer').map((item) => musicSong(toSong({ ...item, ownerText: item.shortBylineText }))).filter(({ length }) => length);
  }
  const PAGES = {
    async artist({ id }, context) {
      const data = await ask('browse', { context, browseId: id });
      const { header } = data;
      const name = textOf(find(header, 'title')[0]);
      learnName(id, name);
      const [top] = find(data, 'musicShelfRenderer');
      const rows = { albums: [], singles: [], clips: [], live: [], alike: [] };
      const more = {};
      for (const shelf of find(data, 'musicCarouselShelfRenderer')) {
        const tiles = shelf.contents.map(tileOf).filter(Boolean);
        const about = shelf.header?.musicCarouselShelfBasicHeaderRenderer;
        const row = Object.keys(SHELVES).find((key) => SHELVES[key].test(textOf(about?.title).trim())) ?? (tiles[0]?.page === 'artist' ? 'alike' : '');
        if (!row) continue;
        rows[row] = tiles;
        const { browseId, params } = about?.moreContentButton?.buttonRenderer?.navigationEndpoint?.browseEndpoint ?? {};
        if (browseId) more[row] = { id: browseId, params };
      }
      const all = find(top?.title, 'browseId')[0] ?? find(top?.bottomEndpoint, 'browseId')[0];
      const videos = [...rows.clips, ...rows.live].filter(({ isVideo }) => isVideo).map(({ id }) => id);
      const [songs, known] = await Promise.all([all ? listSongs(all, context) : withLengths(find(top?.contents, 'playlistItemData').map(({ videoId }) => videoId), context), withLengths(videos, context)]);
      const byId = new Map(known.map((song) => [song.id, song]));
      const pick = (tiles) => tiles.map(({ id }) => byId.get(id)).filter(Boolean);
      return { name, audience: audienceOf(textOf(find(header, 'monthlyListenerCount')[0])), picture: find(header, 'thumbnails')[0]?.at(-1)?.url ?? '', songs: songs.filter(({ id, length }) => id && length), clips: pick(rows.clips), live: pick(rows.live), albums: rows.albums, singles: rows.singles, alike: rows.alike, more };
    },
    async album({ id }, context) {
      const data = await ask('browse', { context, browseId: id });
      const [head] = find(data, 'musicResponsiveHeaderRenderer');
      const isTheirs = isHebrew(textOf(head?.title));
      const artist = (head?.straplineTextOne?.runs ?? []).map((run) => (isTheirs && artistNames.get(run.navigationEndpoint?.browseEndpoint?.browseId)) || run.text).join('');
      const shelf = find(data, 'musicShelfRenderer')[0] ?? data;
      const songs = find(shelf, 'musicResponsiveListItemRenderer').map((item) => {
        const [title = '', author = ''] = columnsOf(item);
        return musicSong({ id: item.playlistItemData?.videoId, title, author: author || artist, length: secondsOf(textOf(find(item.fixedColumns, 'text')[0]) || '0') });
      });
      return { name: textOf(head?.title), form: typeOf(partsOf(textOf(head?.subtitle))[0] ?? ''), about: [artist, partsOf(textOf(head?.subtitle))[1]].filter(Boolean).join(' · '), picture: pictureOf(head, 544), songs: songs.filter(({ id, length }) => id && length) };
    },
    // A channel: what was watched most there, and everything from the newest on
    async channel({ id }) {
      const data = await askPart('channel', 'browse', { context: asWritten(), browseId: id, params: 'EgZ2aWRlb3PyBgQKAjoA' });
      const about = find(data, 'channelMetadataRenderer')[0] ?? {};
      const name = clean(about.title);
      const popular = find(find(data, 'chipViewModel').find(({ text }) => text === 'Vinsælt'), 'token')[0];
      const followers = countOf(/[\d.,]+\s*\S*\s+áskrif/.exec(JSON.stringify(data.header ?? ''))?.[0] ?? '');
      const best = popular ? await moreOf(popular, name).catch(() => null) : null;
      return { name, followers, picture: about.avatar?.thumbnails?.at(-1)?.url ?? '', popular: best?.songs.slice(0, 15) ?? [], songs: channelVideos(data, name), next: nextOf(data) };
    },
    list: async ({ id }, context) => ({ songs: (await listSongs(id, context)).filter((song) => song.id && song.length) }),
    grid: async ({ id, params }, context) => ({ albums: find(await ask('browse', { context, browseId: id, params }), 'musicTwoRowItemRenderer').map((item) => tileOf({ musicTwoRowItemRenderer: item })) }),
  };
  // On its own page a channel doesn't say its name at every video.
  const channelVideos = (data, name) => videosIn(data, 60, 86_400, name).map((video) => ({ ...plainVideo(video), views: video.views, age: video.age }));
  const moreOf = async (next, name) => {
    const data = await askPart('channel', 'browse', { context: asWritten(), continuation: next });
    return { songs: channelVideos(data, name), next: nextOf(data) };
  };
  const sayMore = async ({ key, next, name }) => say('morePage', { key, ...(await moreOf(next, name).catch(() => ({ songs: [], next: '' }))) });
  // Whose video it is: the page of the artist when it is music, or else the channel it was put up in
  async function sayWhose({ id, name, isVideo }) {
    const artist = isVideo ? null : await artistNamed(name).catch(() => null);
    if (artist && LyricsText.similar(artist.name, name)) return say('whose', { id, item: artist });
    const isIn = (channel) => typeof channel === 'string' && /^UC/.test(channel);
    const { videoDetails } = getPlayer()?.getPlayerResponse?.() ?? {};
    let channel = videoDetails?.videoId === id ? videoDetails.channelId : '';
    if (!isIn(channel)) channel = find(find(await ask('next', { videoId: id, context: asWritten() }).catch(() => null), 'videoOwnerRenderer')[0], 'browseId').find(isIn);
    say('whose', { id, item: channel ? { page: 'channel', id: channel, name } : null });
  }
  async function sayPage({ page, key, name = '', ...about }) {
    say('page', { key, ...(await PAGES[page](about, musicIn(name)).catch(() => ({ problem: true }))) });
  }
  async function mix(id, purpose, isVideo, lang) {
    if (isVideo) return say('mix', { id, songs: await alike([id], lang).catch(() => []), purpose });
    const songs = await askPart('mix', 'next', { videoId: id, playlistId: `RD${id}` })
      .then((data) => find(data, 'playlistPanelVideoRenderer').map(toSong).filter((song) => song.id && song.length), () => []);
    say('mix', { id, songs, purpose });
  }

  // --- A whole playlist ---

  // The songs and the way to the next hundred stand in one list. Another list on the same page
  // recommends other videos, and is left alone.
  const videoOf = (item) => item?.lockupViewModel ?? item?.playlistVideoRenderer;
  function listOf(data) {
    if (!data || typeof data !== 'object') return null;
    if (Array.isArray(data) && data.some(videoOf)) return data;
    for (const value of Object.values(data)) {
      const list = listOf(value);
      if (list) return list;
    }
    return null;
  }
  function songOf(item) {
    if (item.videoId) return { ...toSong(item), length: Number(item.lengthSeconds) || 0 };
    const about = item.metadata?.lockupMetadataViewModel;
    const time = find(item.contentImage, 'text').find((text) => /^\d+(:\d\d)+$/.test(text));
    const [row] = find(about, 'metadataRows')[0] ?? [];
    return { id: item.contentId, title: about?.title?.content ?? '', author: row?.metadataParts?.[0]?.text?.content ?? '', length: secondsOf(time ?? '0') };
  }
  async function sayPlaylist({ id }) {
    const songs = new Map();
    let name = '';
    try {
      let data = await ask('browse', { browseId: `VL${id}` });
      name = data.metadata?.playlistMetadataRenderer?.title ?? '';
      while (data) {
        const list = listOf(data) ?? [];
        const before = songs.size;
        for (const song of list.map(videoOf).filter(Boolean).map(songOf)) if (song.id && song.length) songs.set(song.id, song);
        const next = find(list.filter((item) => !videoOf(item)), 'token')[0];
        data = next && songs.size > before && songs.size < 5000 ? await ask('browse', { continuation: next }) : null;
        if (data) say('playlist', { id, got: songs.size });
      }
      // A mix that YouTube makes for one song is not a list that can be opened.
      if (!songs.size && /^RD/.test(id)) {
        const mix = await ask('next', { playlistId: id, videoId: id.slice(-11) });
        for (const song of find(mix, 'playlistPanelVideoRenderer').map(toSong)) if (song.id && song.length) songs.set(song.id, song);
        const first = [...songs.values()][0];
        name = first ? `Mix · ${first.title}` : '';
      }
    } catch {
      return say('playlist', { id, problem: 'offline' });
    }
    if (songs.size) say('playlist', { id, name, songs: [...songs.values()] });
    else say('playlist', { id, problem: name ? 'empty' : 'missing' });
  }

  // --- Rows for the home, made by the editors of YouTube Music ---

  // "Song - Live" would be read as "artist - song".
  const VERSION = /\s[-–—]\s[^-–—]*(live|remix|version|acoustic|edit|remaster|לייב|הופעה|גרסה|רמיקס|אקוסטי)/i;
  const musicSong = ({ id, title, author, length }) => ({ id, author, length, title: VERSION.test(title) ? `${author} - ${title}` : title });
  const browse = (part, request) => askPart(part, 'browse', { context: musicPage(), ...request });
  async function listSongs(id, context = musicPage()) {
    return find(await browse('lines', { browseId: id, context }), 'musicResponsiveListItemRenderer').map((item) => {
      const [title = '', author = ''] = columnsOf(item);
      const length = secondsOf(textOf(find(item.fixedColumns, 'text')[0]) || '0');
      return musicSong({ id: item.playlistItemData?.videoId ?? find(item, 'videoId')[0], title, author, length });
    });
  }
  const genrePage = (params) => browse('genre', { browseId: 'FEmusic_moods_and_genres_category', params });
  const HOME_ROWS = {
    list: ({ id }) => listSongs(id),
    // The clips of a genre come without their length, which another question answers.
    clips: async ({ id }) => {
      const cards = find(await genrePage(id), 'musicTwoRowItemRenderer');
      const videoIds = cards.map((card) => card.navigationEndpoint?.watchEndpoint?.videoId).filter(Boolean);
      const queue = await askPart('queue', 'music/get_queue', { context: musicPage(), videoIds });
      return find(queue, 'playlistPanelVideoRenderer').map((item) => musicSong(toSong({ ...item, ownerText: item.shortBylineText })));
    },
    mood: async ({ id }) => {
      const lists = find(await genrePage(id), 'browseId').filter((name) => String(name).startsWith('VLRDCLAK'));
      return listSongs(lists[0]);
    },
    mix: async ({ id }) =>
      find(await askPart('mix', 'next', { videoId: id, playlistId: `RD${id}` }), 'playlistPanelVideoRenderer').map(toSong).filter((song) => song.id !== id),
    // Only what the artists put up themselves in the last month
    new: async ({ artists }) => {
      const found = await Promise.all(artists.map(async (artist) => {
        const videos = find(await askPart('search', 'search', { query: artist, params: 'EgQIBBAB' }), 'videoRenderer').map(toSong);
        return videos.filter(({ author, length }) => length > 90 && length < 600 && LyricsText.similar(author, artist)).slice(0, 4);
      }));
      return found.flatMap((songs, i) => songs.map((song, at) => [at * 10 + i, song])).sort(([a], [b]) => a - b).map(([, song]) => song);
    },
  };
  // --- Videos: how much each was watched and how old it is say what is worth showing ---

  // YouTube translates the names of videos by machine into the language that asks. Into Icelandic hardly
  // anybody has them translated, so that is what is asked in.
  const asWritten = (country) => ({ client: { ...askAsWeb().client, hl: 'is', ...(country && { gl: country }) } });
  // A plain search is answered in the language of the page: "3d ago", "לפני 3 שב׳", "לפני שנתיים (2)". In another language no age is shown.
  const TIMES = [[/sek|sec|\ds ago|שניי?ה|שניות/, 1 / 86_400], [/mín|min|\dm ago|דק/, 1 / 1440], [/klst|klukku|hour|\dh ago|שע/, 1 / 24], [/deg|dög|day|\dd ago|יום|ימים|יומיים/, 1], [/vik|week|\dw ago|שב/, 7], [/mán|month|\dmo ago|חודש/, 30], [/ár|year|\dy ago|שנ/, 365]];
  function agoOf(text) { // in days
    const unit = TIMES.find(([name]) => name.test(text))?.[1];
    return unit && unit * Number(/\d+/.exec(text)?.[0] ?? (/יים/.test(text) ? 2 : 1));
  }
  const ageOf = (text) => agoOf(text) ?? 60;
  function countOf(text) { // "119.217 áhorf", and in short "119 þ." or "1,2 m."
    const [, number, unit] = /([\d.,]+)\s*(þ|m)?/.exec(text) ?? [];
    if (!number) return 0;
    return unit ? parseFloat(number.replace(',', '.')) * (unit === 'm' ? 1e6 : 1e3) : Number(number.replace(/\D/g, ''));
  }
  const clean = (title = '') => title.replace(/#[^\s#]+|[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').replace(/[\s|\-–]+$/, '').trim();
  // Its name is given for the page of a channel, where the rows begin with how much each was watched.
  function videosIn(data, least = 150, most = 5 * 3600, owner = '') {
    const listed = find(data, 'videoRenderer').map((item) => ({ ...toSong(item), views: countOf(textOf(item.viewCountText)), age: ageOf(textOf(item.publishedTimeText)), ago: agoOf(textOf(item.publishedTimeText)) }));
    const near = find(data, 'lockupViewModel').filter(({ contentType }) => contentType === 'LOCKUP_CONTENT_TYPE_VIDEO').map((item) => {
      const rows = (find(item.metadata, 'metadataRows')[0] ?? []).map((row) => (row.metadataParts ?? []).map((part) => part.text?.content ?? ''));
      const [channel, ...rest] = owner ? [[owner], ...rows] : rows;
      const [views = '', age = ''] = rest.flat().filter(Boolean);
      const time = find(item.contentImage, 'text').find((text) => /^\d+(:\d\d)+$/.test(text));
      return { id: item.contentId, title: item.metadata?.lockupMetadataViewModel?.title?.content ?? '', author: channel?.[0] ?? '', length: secondsOf(time ?? '0'), views: countOf(views), age: ageOf(age) };
    });
    // Without a length it is live, and very short ones are made for a telephone.
    return [...listed, ...near].filter(({ id, title, length }) => id && title && length > least && length < most).map((video) => ({ ...video, title: clean(video.title) || video.title, author: madeBy(clean(video.author)), video: true }));
  }
  // Several who made it together: "Eden og Omer", "Eden og 2 í viðbót"
  const madeBy = (author) => author.replace(/ og \d+ í viðbót$/, '').replace(/ og /g, ' · ');
  const plainVideo = ({ id, title, author, length }) => ({ id, title, author, length, video: true });
  // The best ones first, and not more than two of one channel
  function bestOf(scored, most = 2, seen = []) {
    const channels = {};
    const known = new Set(seen);
    return scored.sort(([a], [b]) => b - a).map(([, video]) => video)
      .filter(({ id, author }) => !known.has(id) && known.add(id) && (channels[author] = (channels[author] ?? 0) + 1) <= most)
      .map(plainVideo);
  }
  // A search in Hebrew brings names in Hebrew all the same, also of videos from India. Where the channel
  // is not a Hebrew one, the name that its makers gave it is asked for.
  const realNames = new Map();
  async function asNamed(videos, lang) {
    if (lang !== 'iw') return videos;
    const nameOf = async (video) => {
      if (/[þðæ]/i.test(video.title) ? false : !isHebrew(video.title) || isHebrew(video.author)) return video;
      if (!realNames.has(video.id)) {
        const address = `/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${video.id}`)}`;
        realNames.set(video.id, fetch(address, { signal: AbortSignal.timeout(4000) }).then((answer) => answer.json()).then(({ title }) => clean(title), () => ''));
      }
      return { ...video, title: (await realNames.get(video.id)) || video.title };
    };
    return Promise.all(videos.map(nameOf));
  }
  const isOurTongue = ({ title, author }, lang) => lang !== 'iw' || isHebrew(title) || isHebrew(author);
  const seenBy = ({ views }) => Math.log10(views + 10);
  // What YouTube puts next to these videos. What stands near several of them fits best.
  async function alike(ids, lang, seen = []) {
    const lists = await Promise.all(ids.map((id) => askPart('near', 'next', { videoId: id, context: asWritten() }).then(videosIn, () => [])));
    const all = new Map();
    lists.forEach((list, from) => list.forEach((video, i) => {
      const [score] = all.get(video.id) ?? [seenBy(video) * 0.25 - Math.min(1, video.age / 1000) + (isOurTongue(video, lang) ? 0.4 : 0)];
      all.set(video.id, [score + (1 - i / 30) * (1 - from * 0.12), video]);
    }));
    return bestOf([...all.values()], 2, [...ids, ...seen]);
  }
  const IN_ENGLISH = /^[\x20-\x7e\u2010-\u2026\p{Extended_Pictographic}\ufe0f]+$/u;
  // What is on the air right now, with how many watch it
  const onAirIn = (data) => find(data, 'videoRenderer').filter((item) => find(item.badges, 'style').includes('BADGE_STYLE_TYPE_LIVE_NOW'))
    .map((item) => ({ ...toSong(item), length: 0, title: clean(textOf(item.title)) || textOf(item.title), author: clean(textOf(item.ownerText)).replace(/ og .*$/, ''), views: countOf(textOf(item.viewCountText)), isLive: true, video: true }));
  const WITHIN = { week: ['EgQIAxAB', 'CAMSBAgDEAE='], month: ['EgQIBBAB', 'EgQIAxAB'], year: ['EgQIBRAB', 'EgQIBBAB'] }; // what fits best, and also what is watched most or newer
  Object.assign(HOME_ROWS, {
    async videos({ texts, abroad = [], within, lang, isHot, isMixed }) {
      const lifetime = { week: 7, month: 30, year: 365 }[within];
      const [fitting, watched] = WITHIN[within];
      const worthOf = async (words, isAbroad) => {
        // What fits the words, and for the first ones also what is watched most
        const asked = words.flatMap((text, i) => (isHot ? [[text, watched]] : i || isMixed ? [[text, fitting]] : [[text, fitting], [text, watched]]));
        const lists = await Promise.all(asked.map(([query, params]) => askPart('search', 'search', { query, params, context: asWritten(isAbroad && 'US') }).then(videosIn, () => [])));
        const worth = new Map(); // id -> [score, video]
        for (const list of lists) list.slice(0, isMixed ? 8 : 25).forEach((video, i) => worth.has(video.id) || video.views < 800 || worth.set(video.id, [seenBy(video) - (video.age / lifetime) * 0.8 - (isHot ? 0 : i * 0.05) + (!isAbroad && isHebrew(video.author) ? 1.5 : 0), video]));
        const top = [...worth.values()].sort(([a], [b]) => b - a).slice(0, 40);
        const named = isAbroad ? top.map(([, video]) => video) : await asNamed(top.map(([, video]) => video), lang);
        const scored = top.map(([score], i) => [score + (isHebrew(named[i].title) && !isHebrew(named[i].author) ? 1.5 : 0), named[i]]);
        return bestOf(scored.filter(([, video]) => (isAbroad ? IN_ENGLISH.test(video.title) : lang !== 'iw' || isOurTongue(video, lang))), isMixed ? 1 : 2);
      };
      const [ours, others] = await Promise.all([worthOf(texts), worthOf(abroad, true)]);
      // Two from here, and then one from abroad
      const all = [];
      while (ours.length || others.length) all.push(...ours.splice(0, 2), ...others.splice(0, isMixed ? 2 : 1));
      return [...new Map(all.map((video) => [video.id, video])).values()];
    },
    async onAir({ texts, abroad, lang }) {
      const from = async (words, isAbroad) => {
        const lists = await Promise.all(words.map((query) => askPart('search', 'search', { query, params: 'EgJAAQ==', context: asWritten(isAbroad && 'US') }).then(onAirIn, () => [])));
        const all = [...new Map(lists.flat().map((video) => [video.id, video])).values()].filter(({ id, views }) => id && views >= (isAbroad ? 400 : 80));
        const named = isAbroad ? all : await asNamed(all, lang);
        const channels = new Set();
        return named.filter((video) => (isAbroad ? IN_ENGLISH.test(video.title) : lang !== 'iw' || isOurTongue(video, lang)))
          .sort((a, b) => b.views - a.views).filter(({ author }) => !channels.has(author) && channels.add(author))
          .map(({ id, title, author, views }) => ({ id, title, author, length: 0, video: true, isLive: true, viewers: views }));
      };
      const [ours, others] = await Promise.all([from(texts), from(abroad, true)]);
      const all = [];
      while (ours.length || others.length) all.push(...ours.splice(0, 2), ...others.splice(0, 2));
      return [...new Map(all.map((video) => [video.id, video])).values()];
    },
    videosLike: ({ ids, seen, lang }) => alike(ids, lang, seen),
    // Only what these channels put up themselves in the last month
    async videosNew({ artists, seen, lang }) {
      const lists = await Promise.all(artists.map((channel) => askPart('search', 'search', { query: channel, params: 'EgQIBBAB', context: asWritten() }).then(videosIn, () => [])));
      return bestOf(lists.flatMap((list, at) => list.filter(({ author }) => author === artists[at]).map((video) => [-video.age, video])), 4, seen);
    },
  });
  async function sayRow({ key, kind, ...about }) {
    say('row', { key, songs: await HOME_ROWS[kind](about).catch(() => null) });
  }

  // --- Sound ---

  const FREQUENCIES = [60, 170, 400, 1000, 3000, 8000];
  let context = null;
  let chain = null;
  let connected = null;
  let bands = FREQUENCIES.map(() => 0);
  let night = false;
  let volume = 70;
  let live = ''; // 'bass' lights the room, 'bars' also draws the sound
  let analyser = null;
  let limiter = false; // false when the page doesn't let it run
  let soundIsMade = null;
  async function makeSound() {
    context = new AudioContext();
    chain = buildSoundChain(context, FREQUENCIES);
    analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0.6 });
    chain.output.connect(analyser);
    context.addEventListener('statechange', () => context.state !== 'running' && context.resume().catch(() => {}));
    const code = URL.createObjectURL(new Blob([`(${limiterWorklet})()`], { type: 'text/javascript' }));
    try {
      await context.audioWorklet.addModule(code);
      limiter = new AudioWorkletNode(context, 'easytube-limiter', { outputChannelCount: [2] });
      analyser.connect(limiter).connect(context.destination);
    } catch {
      limiter = false;
      analyser.connect(context.destination);
    }
    URL.revokeObjectURL(code);
    await useDevice();
  }

  async function applySound() {
    const video = getVideo();
    const active = isShaped();
    if (!video || (video.paused && connected !== video) || (!active && !live && !context)) return;
    await (soundIsMade ??= makeSound());
    if (context.state !== 'running') await Promise.race([context.resume(), new Promise((done) => setTimeout(done, 500))]);
    if (context.state !== 'running') return; // connecting now would mean silence
    if (connected !== video) {
      connected = video;
      context.createMediaElementSource(video).connect(chain.input);
    }
    chain.tune({ bands, volume: 100, night, active }, (param, value) => param.setTargetAtTime(value, context.currentTime, 0.03));
    applyLevel();
  }
  // What is heard now: how strong the bass is, and the whole sound from low to high.
  const samples = new Uint8Array(2048);
  let [quietest, loudest] = [255, 0];
  setInterval(() => {
    if (!live || !connected || connected.paused || document.hidden) return;
    analyser.getByteFrequencyData(samples);
    const step = context.sampleRate / 4096;
    const between = (from, to) => {
      const [first, last] = [Math.floor(from / step), Math.max(Math.floor(from / step) + 1, Math.ceil(to / step))];
      return Math.max(...samples.subarray(first, last));
    };
    // Compared with the last seconds, so a quiet song moves the light as well.
    const bass = between(40, 150);
    quietest = Math.min(quietest + 0.6, bass);
    loudest = Math.max(loudest - 0.6, bass);
    const beat = loudest > 40 ? Math.max(0, (bass - quietest) / Math.max(24, loudest - quietest)) : 0;
    const bars = live === 'bars' ? Array.from({ length: 28 }, (_, i) => between(40 * 350 ** (i / 28), 40 * 350 ** ((i + 1) / 28))) : undefined;
    say('heard', { beat: Math.round(beat * 100) / 100, bars });
  }, 45);

  // --- How loud a song is ---
  //
  // YouTube turns loud recordings down, most songs by 3 to 6 dB, and says by how much. Here a
  // song plays as loud as it was recorded, and one that was recorded more quietly is raised
  // towards the others. As long as our own volume leaves room, that is only a number. Near the
  // full level the limiter keeps the peaks whole, also those that are over it in the recording.

  const COMMON = 6; // dB above YouTube's level: as loud as most of today's songs are recorded
  const MOST = 2; // dB; more flattens the loud parts of a song that has quiet ones
  const LOUDEST = 8;
  let loudness = null; // dB of this recording above YouTube's level, when it is known
  function readLoudness(response, id) {
    if (!id || response?.videoDetails?.videoId !== id) return;
    const next = response.playerConfig?.audioConfig?.loudnessDb ?? null;
    if (next === loudness) return;
    loudness = next;
    applyLevel();
  }
  const ratio = (decibels) => 10 ** (decibels / 20);
  function liftOf(level) {
    if (level === null) return 0;
    if (level > LOUDEST) return LOUDEST - level;
    return Math.max(0, Math.min(MOST, COMMON - level));
  }
  const isShaped = () => night || bands.some((gain) => gain !== 0);
  const levelNow = () => (volume / 100) * ratio(liftOf(loudness));
  const needsRoom = () => levelNow() > 0.85;

  // The volume of the video itself is ours. YouTube still sees the one that it has set.
  const realVolume = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  const ownVideos = new WeakSet();
  function takeVolume(video) {
    if (ownVideos.has(video)) return;
    ownVideos.add(video);
    let seen = realVolume.get.call(video);
    Object.defineProperty(video, 'volume', {
      configurable: true,
      get: () => seen,
      set(value) {
        seen = value;
        applyLevel();
      },
    });
  }
  function applyLevel() {
    const video = getVideo();
    if (!video) return;
    takeVolume(video);
    const canLift = Boolean(limiter) && connected === video;
    if (needsRoom() && !canLift && limiter !== false) applySound();
    let level = Math.min(1, levelNow());
    let rest = 1; // what is added after the equalizer
    if (canLift && volume > 0) {
      // The equalizer gets the song at the level it was made for.
      if (isShaped()) level = Math.min(1, (volume / 100) * ratio(-Math.max(-6, loudness ?? 0)));
      if (!night) rest = levelNow() / level;
    }
    realVolume.set.call(video, level);
    if (!limiter) return;
    const [gain, ceiling] = ['gain', 'ceiling'].map((name) => limiter.parameters.get(name));
    const now = context.currentTime;
    gain.cancelScheduledValues(now);
    gain.setTargetAtTime(rest, now, 0.02);
    ceiling.cancelScheduledValues(now);
    if (level * rest > 0.85) ceiling.setValueAtTime(CEILING, now);
    else ceiling.setValueAtTime(100, now + 0.25); // there is room for everything
  }
  const CEILING = ratio(-0.3);
  function applyVolume() {
    const player = getPlayer();
    if (!player?.setVolume) return;
    player.setVolume(volume);
    applyLevel();
    if (volume > 0 && player.isMuted?.()) player.unMute();
  }

  // Devices are remembered by name: their ids can change when they are connected again.
  let device = ''; // '' is what Windows uses
  let isLost = false;
  let resumeLater = false;
  const outputs = async () =>
    (await navigator.mediaDevices.enumerateDevices()).filter(({ kind, deviceId }) => kind === 'audiooutput' && deviceId !== 'communications');

  async function useDevice() {
    const id = device ? (await outputs()).find(({ label }) => label === device)?.deviceId : '';
    if (id === undefined) return false;
    try {
      // Once the sound goes through our chain, only the chain has a device.
      await context?.setSinkId(id);
      if (connected !== getVideo()) await getVideo()?.setSinkId(id);
    } catch {
      return false;
    }
    return true;
  }
  async function checkDevices() {
    const list = await outputs();
    const usual = list.find(({ deviceId }) => deviceId === 'default')?.label.replace(/^.*? - /, '') ?? '';
    const names = list.filter(({ deviceId }) => deviceId !== 'default').map(({ label }) => label);
    say('devices', { names, usual });
    if (!device) return;
    const isHere = names.includes(device);
    if (!isHere && !isLost) {
      isLost = true;
      resumeLater = !getVideo()?.paused;
      getVideo()?.pause();
    } else if (isHere && isLost && (await useDevice())) {
      isLost = false;
      if (resumeLater) getPlayer()?.playVideo();
    }
  }
  navigator.mediaDevices.addEventListener('devicechange', checkDevices);

  // --- Orders from our window ---

  const orders = {
    prepare,
    play: ({ id, at, isOn }) => load(id, at, isOn),
    toggle: ({ isOn }) => {
      hold(false);
      isMeantToPlay = isOn ?? Boolean(getVideo()?.paused);
      tries = 0;
      isMeantToPlay ? getPlayer()?.playVideo() : getPlayer()?.pauseVideo();
    },
    seek: ({ to }) => getPlayer()?.seekTo(to, true),
    volume: ({ to }) => {
      volume = to;
      applyVolume();
    },
    sound: (sound) => {
      ({ bands, night, live } = sound);
      applySound();
    },
    device: async ({ name }) => {
      device = name;
      isLost = false;
      await useDevice();
      checkDevices();
    },
    search,
    page: sayPage,
    searchOn,
    morePage: sayMore,
    whose: sayWhose,
    mix: ({ id, purpose, isVideo, lang }) => mix(id, purpose, isVideo, lang),
    words: sayWords,
    // The page of a TV isn't told what a video is about.
    category: async ({ id }) => {
      const about = await ask('player', { videoId: id }).catch(() => null);
      say('category', { id, category: about?.microformat?.playerMicroformatRenderer?.category });
    },
    subtitles: saySubtitles,
    row: sayRow,
    playlist: sayPlaylist,
    quality: ({ to }) => {
      best = to;
      setQuality(isUnseen ? Math.min(SMALL, best) : best);
    },
    rest: ({ on }) => {
      isUnseen = on;
      setQuality(on ? Math.min(SMALL, best) : best);
      if (!on && small.has(current)) sharpen();
    },
    ping: async ({ askedAt }) => {
      const from = performance.now();
      const isFine = await fetch('/generate_204', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then(({ ok }) => ok, () => false);
      say('pong', { askedAt, ms: isFine ? Math.round(performance.now() - from) : null });
    },
    check: () => document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: '{"check":true}' })),
  };
  document.addEventListener('hadar-do', ({ detail }) => {
    const order = JSON.parse(detail);
    orders[order.type]?.(order);
  });

  document.addEventListener('yt-adblock-engine', ({ detail }) => {
    const { type, result } = JSON.parse(detail);
    if (type === 'checked') say('checked', { result });
  });

  // The keys on the keyboard for the next and the previous song, from any program.
  const { setActionHandler } = MediaSession.prototype;
  const keys = { nexttrack: () => say('next'), previoustrack: () => say('previous') };
  // The TV itself and its soundbar can stop a song too.
  if (isOnTv) for (const [action, isOn] of [['play', true], ['pause', false], ['stop', false]]) keys[action] = () => say('wish', { isOn });
  MediaSession.prototype.setActionHandler = function (action, run) {
    return setActionHandler.call(this, action, keys[action] ?? run);
  };
  for (const action of Object.keys(keys)) navigator.mediaSession.setActionHandler(action, null);

  // --- What happens ---

  window.addEventListener('ended', ({ target }) => {
    if (target === getVideo() && !getPlayer()?.classList.contains('ad-showing')) say('ended', { id: getPlayer().getVideoData().video_id });
  }, true);

  // After a long while YouTube stops and asks whether anyone is listening.
  document.addEventListener('yt-popup-opened', () => {
    if (getVideo()?.paused && !isHeld && isMeantToPlay) getPlayer().playVideo();
  });
  setInterval(() => (window._lact = Date.now()), 60_000);

  let ad = null;
  function handleAd(video) {
    const isAd = Boolean(getPlayer()?.classList.contains('ad-showing'));
    if (isAd) {
      if (!ad) {
        ad = { rate: video.playbackRate };
        say('ad', { id: getPlayer().getVideoData().video_id });
        document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: '{"adWasShown":true}' }));
      }
      video.muted = true;
      video.playbackRate = 16;
      document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button')?.click();
    } else if (ad) {
      video.muted = false;
      video.playbackRate = ad.rate;
      ad = null;
    }
    return isAd;
  }

  let lastTime = 0;
  let current = '';
  let failedSince = 0;
  let lastTry = 0;

  // A sound card that is gone gives no error once the sound goes through our chain: the
  // song simply stands still. Then the card is opened again until the song moves.
  let stoodAt = -1;
  let standsSince = 0;
  let isSilent = false;
  function watchSound(video) {
    const now = Date.now();
    if (video.paused || video.readyState < 3 || connected !== video) {
      standsSince = now;
      return;
    }
    if (video.currentTime !== stoodAt) {
      if (!isSilent) standsSince = now;
      else if (now - lastTry > 1500) isSilent = false; // it really moves again
      stoodAt = video.currentTime;
      return;
    }
    if (now - standsSince < 2500) return;
    isSilent = true;
    if (now - lastTry < 4000) return;
    lastTry = now;
    context.setSinkId({ type: 'none' }).then(useDevice).catch(() => {});
  }
  // A TV has one place for videos, and may stop ours by itself. As long as the song is wanted it is
  // started again, and if that doesn't help it is opened again where it stood.
  let tries = 0;
  let triedAt = 0;
  let stoppedSince = 0;
  function keepGoing(player, video, id) {
    const now = Date.now();
    if (document.hidden && video.paused) isMeantToPlay = false; // left for another app
    const isStopped = video.paused && !video.ended && isMeantToPlay && !isHeld && [1, 2, 5].includes(player.getPlayerState?.());
    if (!isStopped) {
      stoppedSince = now;
      if (!video.paused && now - triedAt > 5000) tries = 0;
      return;
    }
    if (now - stoppedSince < 700 || now - triedAt < 1300 || tries > 3) return;
    tries++;
    triedAt = now;
    if (tries < 3) player.playVideo();
    else if (tries === 3) player.loadVideoById({ videoId: id, startSeconds: lastTime });
    else isMeantToPlay = false;
  }
  let bars = 0; // the black ones that are a part of the picture, measured below
  // A video can also be wider than the screen by itself. Then the bars are around it, and no look at
  // its picture finds them. Both together, as a part of the height of the screen:
  const around = ({ videoWidth, videoHeight }) => {
    const part = videoWidth && videoHeight ? Math.max(0, (1 - (16 / 9) / (videoWidth / videoHeight)) / 2) : 0;
    return part < 0.01 ? 0 : part;
  };
  const allBars = (video) => around(video) + bars * (1 - 2 * around(video));

  // And one that is narrower than the screen has them at its sides.
  const sidesOf = ({ videoWidth, videoHeight }) => (videoWidth && videoHeight ? Math.max(0, (1 - videoWidth / videoHeight / (16 / 9)) / 2) : 0);

  function look() {
    const player = getPlayer();
    const video = getVideo();
    if (!player?.getVideoData || !video) return;
    // The page may have opened with another song than the one we want now.
    const { video_id: id, title, author } = player.getVideoData();
    if (wanted && id && id !== wanted.id) return;
    if (id && id !== current) {
      current = id;
      failedSince = 0;
      lastTime = wanted?.at ?? 0;
      if (!isUnseen && small.has(id)) sharpen();
      applyVolume();
      applySound();
      if (device) useDevice();
    }
    if (handleAd(video)) return;
    if (continueFrom && video.currentTime > 0) {
      if (continueFrom.id === id && continueFrom.at > 2) player.seekTo(continueFrom.at, true);
      continueFrom = null;
    }

    if (isOnTv) keepGoing(player, video, id);
    watchSound(video);

    const response = player.getPlayerResponse?.();
    readLoudness(response, id);
    if (id && boardOf !== id && response?.videoDetails?.videoId === id) {
      boardOf = id;
      edgesOn = false;
      say('board', { id, spec: response.storyboards?.playerStoryboardSpecRenderer?.spec });
    }
    const status = response?.playabilityStatus?.status;
    const hasError = Boolean(video.error || player.querySelector('.ytp-error')?.childElementCount);
    let isStopped = false;
    if (hasError || (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE')) {
      failedSince ||= Date.now();
      if (status === 'OK') {
        // The song is fine, so it is this computer: the sound card is gone. Try again.
        isStopped = true;
        if (Date.now() - lastTry > 4000) {
          lastTry = Date.now();
          player.loadVideoById({ videoId: id, startSeconds: lastTime });
        }
      } else if (Date.now() - failedSince > 5000) {
        failedSince = Infinity; // said once
        say('failed', { id: wanted?.id ?? id });
      }
    } else if (failedSince !== Infinity && video.currentTime > 0.1) failedSince = 0;

    const isPlaying = !video.paused && !video.ended;
    if (isPlaying && live && connected !== video) applySound();
    if (isPlaying && video.readyState > 2) lastTime = video.currentTime; // while it is brought it says 0
    say('state', {
      id,
      title,
      author,
      time: video.currentTime,
      at: performance.timeOrigin + performance.now(),
      rate: video.playbackRate,
      // Our sound chain is heard a little later than the picture is seen.
      delay: connected === video && context.state === 'running' ? Math.min(0.4, (context.baseLatency || 0) + (context.outputLatency || 0)) : 0,
      length: Number.isFinite(video.duration) ? video.duration : 0,
      isPlaying,
      isReady: video.readyState > 2 && video.currentTime > 0.05,
      category: response && response.videoDetails?.videoId === id ? response.microformat?.playerMicroformatRenderer?.category : undefined,
      isLive: Boolean(player.getVideoData().isLive),
      around: around(video),
      beside: sidesOf(video),
      bars: allBars(video),
      isShaped: true,
      isLost: isLost || isSilent || (status === 'OK' && failedSince > 0 && failedSince !== Infinity),
    });
  }
  setInterval(look, 200);

  // Black bars above and below the picture, as a part of its height. A dark scene looks like
  // bars too, so the smallest of the last looks counts.
  // The browser makes these small copies on the side, so even a 4K picture costs nothing here.
  const smallCopy = async (video, width, height, { top = 0, low = 0, sides = 0 } = {}) => {
    const { videoWidth: wide, videoHeight: high } = video;
    const copy = await createImageBitmap(video, wide * sides, high * top, wide * (1 - 2 * sides), high * (1 - top - low), {
      resizeWidth: width, resizeHeight: height, resizeQuality: 'low',
    });
    const paint = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    paint.drawImage(copy, 0, 0);
    copy.close();
    return paint.getImageData(0, 0, width, height).data;
  };
  // A video that changes its shape in the middle: its edges are looked at with every picture.
  let boardOf = '';
  let edgesOn = false;
  const edges = new OffscreenCanvas(160, 90).getContext('2d', { willReadFrequently: true });
  function readEdges(video) {
    edges.drawImage(video, 0, 0, 160, 90);
    const { data } = edges.getImageData(0, 0, 160, 90);
    const isDark = (x, y) => data[(y * 160 + x) * 4] + data[(y * 160 + x) * 4 + 1] + data[(y * 160 + x) * 4 + 2] < 60;
    const isRow = (y) => {
      for (let x = 1; x < 160; x += 3) if (!isDark(x, y)) return false;
      return true;
    };
    const isColumn = (x) => {
      for (let y = 1; y < 90; y += 3) if (!isDark(x, y)) return false;
      return true;
    };
    let [above, below, columns] = [0, 0, 0];
    while (above < 90 && isRow(above)) above++;
    if (above > 72) return null;
    while (isRow(89 - below)) below++;
    while (columns < 80 && isColumn(columns) && isColumn(159 - columns)) columns++;
    return { above: above / 90, below: below / 90, sides: columns / 160 };
  }
  let saidEdges = '';
  function watchEdges() {
    const video = getVideo();
    if (!edgesOn || !video?.requestVideoFrameCallback) return;
    video.requestVideoFrameCallback(() => {
      if (!edgesOn) return;
      const now = document.hidden || isUnseen ? null : readEdges(video);
      const sign = now && `${now.above} ${now.below} ${now.sides}`;
      if (now && sign !== saidEdges) say('edges', { id: current, ...now });
      if (now) saidEdges = sign;
      watchEdges();
    });
  }
  orders.edges = ({ isOn }) => {
    if (edgesOn === isOn) return;
    edgesOn = isOn;
    saidEdges = '';
    watchEdges();
  };
  let looks = [];
  let barsOf = '';
  async function measureBars(video) {
    if (barsOf !== current) [looks, barsOf, bars] = [[], current, 0];
    const data = await smallCopy(video, 24, 90);
    if (barsOf !== current) return;
    const isBlack = (row) => {
      for (let i = row * 96; i < (row + 1) * 96; i += 4) if (data[i] + data[i + 1] + data[i + 2] > 60) return false;
      return true;
    };
    let rows = 0;
    while (rows < 22 && isBlack(rows) && isBlack(89 - rows)) rows++;
    if (rows === 22) return; // all dark: nothing to learn
    looks = [...looks, rows].slice(-8);
    if (looks.length >= 3) bars = Math.min(...looks) / 90;
    if (looks.length === 3) look(); // the video is shown once its shape is known
  }
  // Of a new video three looks at once, and then now and then.
  let measuredAt = 0;
  setInterval(() => {
    const video = getVideo();
    const now = performance.now();
    return;
    if (!video || video.paused || video.readyState < 2 || document.hidden || getPlayer()?.getVideoData?.().video_id !== current) return;
    measuredAt = now;
    {}
  }, 60);

  // A tiny copy of the picture, to light the room with.
  let isLightWanted = false; // in the big screen there is no room to light, unless the video leaves some
  let isCopying = false;
  let cut = null; // what is black around the video gives no light (see cutStage in ui/shapes.js)
  orders.cut = (shape) => (cut = shape);
  
  setInterval(async () => {
    const video = getVideo();
    if (!isLightWanted || isCopying || !video || video.paused || video.readyState < 2 || document.hidden || getPlayer()?.classList.contains('ad-showing')) return;
    isCopying = true;
    const data = await smallCopy(video, 32, 18, cut ?? { top: bars, low: bars }).catch(() => null);
    isCopying = false;
    if (data) say('light', { pixels: btoa(String.fromCharCode(...data)) });
  }, 90);

  // How long each picture of the video stayed, for a while (see noteChange in ui/app.js).
  orders.watch = ({ time }) => {
    const video = getVideo();
    if (!video) return;
    const startedAt = performance.now();
    const gaps = [];
    let last = startedAt;
    let handle;
    const next = () => (handle = video.requestVideoFrameCallback(seen));
    const seen = () => {
      const now = performance.now();
      if (now - last > 90) gaps.push([Math.round(last - startedAt), Math.round(now - last)]);
      last = now;
      next();
    };
    next();
    setTimeout(() => {
      video.cancelVideoFrameCallback(handle);
      const rest = performance.now() - last;
      if (rest > 90) gaps.push([Math.round(last - startedAt), Math.round(rest)]);
      say('watched', { size: `${video.videoWidth}x${video.videoHeight}`, gaps });
    }, time);
  };

  document.addEventListener('selah-room', () => {
    say('hello', { id: new URLSearchParams(location.search).get('v') });
    checkDevices();
  });
})();

;
// What the window of the computer does for the room (src/main.js, src/services.js,
// src/player-preload.js), here on the TV, where the room and the player share one page.

const bridge = (() => {
  async function getJson(address, query = {}) {
    const url = new URL(address);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(10_000) });
    if (response.status === 404) return []; // both services use it for "nothing found"
    if (!response.ok) throw new Error(`${url.host} answered ${response.status}`);
    return response.json();
  }
  // Without an artist: every song of that name.
  async function lyrics({ artist, track }) {
    const url = 'https://lrclib.net/api/search';
    let results = await getJson(url, artist ? { track_name: track, artist_name: artist } : { track_name: track });
    if (!results.length && artist) results = await getJson(url, { q: `${artist} ${track}` });
    return results.map((item) => ({
      track: item.trackName ?? '', artist: item.artistName ?? '', duration: item.duration ?? 0, synced: item.syncedLyrics, plain: item.plainLyrics,
    }));
  }
  // The video id is never sent, only the first 4 characters of its hash, which match many.
  async function segments(id) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
    const prefix = [...hash.slice(0, 2)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const found = await getJson(`https://sponsor.ajay.app/api/skipSegments/${prefix}`, {
      categories: '["sponsor","selfpromo","interaction","intro","outro","music_offtopic"]',
      actionTypes: '["skip"]',
    });
    return (found.find((item) => item.videoID === id)?.segments ?? [])
      .map(({ segment: [start, end], category }) => ({ start, end, category }))
      .filter(({ start, end }) => end - start >= 1);
  }

  // New methods against ads, once a day, or every ten minutes when none of the known ones works
  async function findMethods(urgent) {
    const known = JSON.parse(localStorage.getItem('selah-methods') ?? '{"at":0,"methods":[]}');
    if (Date.now() - known.at > (urgent ? 10 * 60_000 : 24 * 60 * 60_000)) {
      const text = await fetch('https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/quick-fixes.txt', { credentials: 'omit', signal: AbortSignal.timeout(8000) }).then((answer) => (answer.ok ? answer.text() : ''), () => '');
      const methods = readMethods(text);
      Object.assign(known, { at: Date.now(), methods: methods.length ? methods : known.methods });
      localStorage.setItem('selah-methods', JSON.stringify(known));
    }
    const engine = JSON.parse(localStorage.getItem('ypl-engine') ?? '{}');
    if (known.methods.length) engine.extra = known.methods;
    document.dispatchEvent(new CustomEvent('yt-adblock-set', { detail: JSON.stringify({ engine, areMethodsNew: true }) }));
  }
  document.addEventListener('yt-adblock-engine', ({ detail }) => JSON.parse(detail).type === 'findMethods' && findMethods(true));
  setTimeout(() => findMethods(false), 6000);

  const quietly = (work) => (about) => work(about).catch(() => null); // no connection: null
  const nothing = () => {};
  return {
    lyrics: quietly(lyrics),
    segments: quietly(segments),
    version: async () => VERSION,
    google: async () => ({ answer: { isReady: false, isConnected: false, name: '' } }), // not on the TV yet
    window: (action) => action === 'close' && window.close(),
    tray: nothing, onOrder: nothing, note: nothing, download: nothing, onBig: nothing,
    share: nothing, onLink: nothing, asked: async () => null,
    alive: boot.isAlive,
    restart: boot.restart,
    onUpdate: (run) => boot.onUpdate(() => (document.hidden ? boot.restart() : run('ready'))), // when nobody looks, right away
  };
})();

function openRoom() {
document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: "https://fonts.googleapis.com/css2?family=Noto+Sans+Hebrew:wdth,wght@62.5..100,300..900&display=swap" }));
document.head.append(Object.assign(document.createElement('style'), { textContent: "/* A dark room lit by the song. Every color comes from one hue: that of the picture. */\n@property --hue { syntax: '<number>'; inherits: true; initial-value: 40; }\n:root {\n  --hue: 40;\n  --room: oklch(0.15 0.03 var(--hue));\n  --raised: oklch(0.27 0.045 var(--hue));\n  --lifted: oklch(0.36 0.06 var(--hue));\n  --light: oklch(0.85 0.14 var(--hue));\n  --on-light: oklch(0.2 0.05 var(--hue));\n  --text: oklch(0.975 0.01 var(--hue));\n  --soft: oklch(0.82 0.035 var(--hue));\n  --move: 0.7s cubic-bezier(0.25, 0.9, 0.25, 1);\n  --screen: min(66vw, calc((100vh - 495px) * 16 / 9));\n  --text-side: right; /* also for a name in the other language */\n  --panel: min(38vw, 660px);\n  --deck: max(var(--screen), min(930px, calc(100vw - 60px)));\n  --peek: clamp(315px, 19vw, 450px); /* the small window */\n  --edge: max(5vw, 36px); /* where everything begins and ends */\n  --pic: clamp(168px, min(9.2vw, 17vh), 300px); /* the picture of the song under the lists */\n  --bar: calc(var(--pic) * 0.5625 + 78px); /* how much room it takes from below */\n  --floor: color-mix(in oklch, var(--room) 72%, #000); /* the dark that pictures go down into */\n  --side: 1; /* the side the room is read from: 1 is right, -1 is left */\n  color-scheme: dark;\n}\n[dir='ltr'] { --side: -1; --text-side: left; }\n* { box-sizing: border-box; min-width: 0; }\n#selah { overflow: hidden; background: #000; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', 'Segoe UI', sans-serif; user-select: none; }\nbutton, input { font: inherit; color: inherit; }\nbutton { padding: 0; border: 0; background: none; cursor: pointer; }\nh1, h2, p, ul { margin: 0; padding: 0; list-style: none; }\ncanvas { display: block; }\nsvg { display: block; width: 36px; height: 36px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }\n:focus-visible { outline: 3px solid var(--text); outline-offset: 4.5px; }\n[hidden] { display: none !important; }\n\n/* --- The opening (ui/intro.js). The app is already working behind it. --- */\n#splash, #splash-light { position: fixed; z-index: 99; inset: 0; overflow: hidden; pointer-events: none; }\n#splash { background: #0b0c10; }\n#splash-light { opacity: 0; }\n/* The light behind the button: the same soft light as behind the videos. Two lights, a warm and\n   a cold one, run around it until the room is ready. They turn on the graphics card, so they go on\n   while the window itself stands still. Made four times smaller, which looks the same. */\n#splash .glow { position: absolute; opacity: 0; }\n#splash .glow > i { position: absolute; top: 0; left: 0; overflow: hidden; width: 25%; height: 25%; transform-origin: 0 0; }\n#splash .near { border-radius: 14%; transform: scale(4); filter: blur(calc(var(--size) * 0.01)); }\n#splash .far { border-radius: 50%; transform: translate(-16%, -25%) scale(5.28, 6); filter: blur(calc(var(--size) * 0.024)); opacity: 0.5; }\n#splash .glow b { position: absolute; top: 50%; left: 50%; width: 130%; aspect-ratio: 1; margin: -65%; background: conic-gradient(from 250deg, #ff7a2e, #f7a98a 13%, #7a5f9c 32%, #2c3f8f 40%, #2f7dff 50%, #b9b4f6 64%, #83588a 82%, #a8442a 92%, #ff7a2e); animation: around 1.6s linear infinite; will-change: transform; }\n@keyframes around { to { transform: rotate(1turn); } }\n#splash .grain { position: absolute; inset: 0; opacity: 0.5; }\n:is(#splash, #splash-light) canvas { position: absolute; max-width: none; }\n#splash img { position: absolute; left: 50%; opacity: 0; transform: translateX(-50%); }\n\n/* The dark moment while the window changes its size */\n#veil { position: fixed; z-index: 90; inset: 0; background: #000; opacity: 0; pointer-events: none; transition: opacity 0.26s; }\n.veiled #veil { opacity: 1; transition-duration: 0.11s; }\n.veiled :is(#wall, .tv, #deck, .view, #names) { transition: none; }\n\n/* --- The window --- */\n#app { position: absolute; inset: 0; overflow: clip; background: var(--room); }\n/* Blurred while small and then enlarged: the same look for a fraction of the work. */\n#light { position: absolute; top: -12%; left: -12%; width: 15.5%; height: 15.5%; transform: scale(8); transform-origin: 0 0; filter: blur(18px) saturate(1.5) brightness(var(--glow, 1)); opacity: 0.85; }\n#shade { position: absolute; inset: 0; background: linear-gradient(color-mix(in oklch, var(--room) 62%, transparent), transparent 165px), radial-gradient(ellipse 90% 75% at 50% 34%, transparent 35%, color-mix(in oklch, var(--room) 55%, transparent) 100%), linear-gradient(transparent 46%, color-mix(in oklch, var(--room) 84%, transparent) 84%); transition: background-color 0.5s; }\n.away #shade { background-color: color-mix(in oklch, var(--room) 74%, transparent); }\n\n/* The window is moved by its top edge. */\nheader { -webkit-app-region: drag; position: absolute; z-index: 5; inset: 0 0 auto; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 90px; padding: 0 33px; transition: opacity 0.4s; }\nheader button { -webkit-app-region: no-drag; }\nnav { display: flex; gap: 9px; }\nnav button { min-height: 66px; padding: 0 24px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; transition: color 0.2s, background 0.2s; }\nnav button:hover { color: var(--text); }\nnav button[aria-current] { color: var(--text); font-weight: 700; background: rgb(255 255 255 / 0.1); }\n.win { display: flex; gap: 3px; margin-inline: -12px; }\n.win:last-child { justify-self: end; }\n.win button { display: grid; place-items: center; width: 66px; height: 60px; border-radius: 15px; color: var(--soft); }\n.win button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.win .close:hover { background: #d13438; color: #fff; }\n.win:last-child button { color: var(--text); }\n.win svg { width: 33px; height: 33px; }\n.win:first-child svg { width: 25.5px; height: 25.5px; }\n.win .solid { fill: currentColor; stroke: none; }\n/* From the song back to the search or the list it was picked from */\n#return { position: absolute; top: 12px; inset-inline-start: 237px; display: flex; align-items: center; gap: 13.5px; max-width: min(420px, calc(50vw - 495px)); height: 66px; padding-inline: 9px 27px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 24px; font-weight: 600; transition: background 0.2s, color 0.2s, opacity 0.3s, transform var(--move), visibility 0s; }\n#return svg { flex: none; width: 48px; height: 48px; padding: 10.5px; border-radius: 50%; background: var(--light); color: var(--on-light); stroke-width: 2.4; transition: transform 0.25s; }\n#return span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#return:hover { background: rgb(255 255 255 / 0.2); }\n#return:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n.away #return { visibility: hidden; opacity: 0; transform: translateX(calc(-14px * var(--side))); transition: opacity 0.2s, transform var(--move), visibility 0s 0.2s; }\n[dir='ltr'] #return { inset-inline-start: 237px; }\n[dir='ltr'] #return svg { scale: -1 1; }\n\n/* In English the room is mirrored, but Windows keeps its buttons on the right. */\n[dir='ltr'] .win:first-child { flex-direction: row-reverse; justify-self: end; order: 3; }\n[dir='ltr'] nav { order: 2; }\n[dir='ltr'] .win:last-child { justify-self: start; }\n[dir='ltr'] :is([data-do='back'], [data-do='next']) svg { transform: scaleX(-1); }\n\n/* --- Now playing: screens hanging in the room --- */\n.view { position: absolute; inset: 90px 0 0; transition: opacity 0.4s, transform var(--move), visibility 0s; }\n.view[inert] { visibility: hidden; opacity: 0; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n#now[data-off] { transform: scale(0.94); }\n/* It fades only when it is left. Coming from the corner of the home it would show up large for a moment. */\n#selah:not(.leaving) #now[data-off] { transition: none; }\n#wall { position: absolute; top: 9px; left: 50%; width: var(--screen); aspect-ratio: 16 / 9; margin-left: calc(var(--screen) / -2); perspective: 2250px; transition: transform var(--move); }\n.tv { position: absolute; inset: 0; overflow: hidden; border-radius: 27px; background: var(--raised); cursor: pointer; transition: transform var(--move), opacity 0.6s, filter 0.6s; }\n.tv img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.tv.unshaped { opacity: 0; } /* for a moment, until it is known how it is cut */\n.tv.square { background: #000; }\n.tv.square img { clip-path: inset(0 21.95%); }\n/* The real video waits under the picture of the song, and is uncovered once it plays. */\n#stage { position: absolute; z-index: 2; inset: 0; overflow: hidden; border-radius: 27px; background: #000; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); opacity: 0; }\n/* The page in it always keeps one size and is only scaled. When its size changed, YouTube\n   laid everything out again and the video stood still for a moment. */\n#stage webview { position: absolute; top: 0; left: 0; width: var(--page); height: calc(var(--page) * 0.5625); transform: scale(var(--scale, 1)); transform-origin: 0 0; pointer-events: none; } /* the mouse belongs to this window, not to the page */\n#stage.live { opacity: 1; }\n/* The light of the video itself, where it leaves the screen free (paintAura in shapes.js). Blurred while\n   it is small, as the light of the room. */\n#aura { position: absolute; z-index: 1; inset: 0; display: none; overflow: hidden; background: #0b0c10; }\n#aura canvas { position: absolute; top: -12%; left: -12%; width: 15.5%; height: 15.5%; transform: scale(8); transform-origin: 0 0; filter: blur(13.5px) saturate(1.35) brightness(0.72); }\n.boxed:is(.big, .mini) #aura { display: block; }\n.big #wall:has(#stage:not(.live)) #aura { display: block; } /* and while the video comes */\n.boxed:is(.big, .mini) #stage { clip-path: inset(var(--bars, 0%) var(--sides, 0%) var(--low, 0%)); }\n/* Films come with black bars above and below. The screen on the wall is cut to the picture. */\n#selah:not(.big, .mini) :is(#stage, .tv) { clip-path: inset(var(--bars, 0%) var(--sides, 0%) var(--low, 0%) round 27px); }\n.tv[data-pos='0'].live { opacity: 0; transition: transform var(--move), opacity 0.35s; }\n.tv[data-pos='0'] { z-index: 3; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); }\n.tv[data-pos='1'] { transform: translateX(calc(-89% * var(--side))) rotateY(calc(26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv[data-pos='-1'] { transform: translateX(calc(89% * var(--side))) rotateY(calc(-26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv:is([data-pos='1'], [data-pos='-1']):hover { filter: brightness(0.85); }\n.tv[data-pos='2'] { transform: translateX(calc(-150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n.tv[data-pos='-2'] { transform: translateX(calc(150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n/* The light behind the screen, moved by the bass */\n#halo { position: absolute; z-index: 1; inset: calc(6% + var(--bars, 0%) * 0.56) calc(3% + var(--sides, 0%)) calc(6% + var(--low, 0%) * 0.56); border-radius: 90px; background: var(--light); filter: blur(69px); opacity: 0; }\n#floor { position: absolute; top: calc(100% + 7.5px); translate: 0 calc(var(--low, 0%) / -0.46); left: var(--sides, 0%); width: calc(100% - 2 * var(--sides, 0%)); height: 46%; transform: scaleY(-1); filter: blur(18px); opacity: 0.5; mask: linear-gradient(transparent 20%, #000) no-repeat, linear-gradient(to right, transparent, #000 12% 88%, transparent) no-repeat; mask-composite: intersect; }\n\n#deck { position: absolute; left: 50%; bottom: 30px; width: var(--screen); min-width: min(930px, calc(100vw - 60px)); transform: translateX(-50%); transition: opacity 0.4s, transform var(--move); }\n/* Next to an open panel the names move over, so the panel may use the whole height. */\n#names { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 39px; align-items: center; transition: padding var(--move); }\n.open:not(.big) #names { padding-inline-start: max(0px, calc(4vw + var(--panel) + 39px - (100vw - var(--deck)) / 2)); }\n#title { text-align: var(--text-side); font-size: calc(clamp(60px, 5.6vw, 123px) * var(--fit, 1)); font-weight: 900; font-stretch: 62.5%; line-height: 0.95; letter-spacing: -0.01em; text-shadow: 0 3px 45px rgb(0 0 0 / 0.35); margin-bottom: -0.14em; padding-bottom: 0.2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n/* The name of a video is a sentence. It gets two lines of smaller letters. */\n.video #title { margin-bottom: -0.03em; padding-bottom: 0.09em; display: -webkit-box; font-size: clamp(37.5px, 2.7vw, 66px); line-height: 1.06; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#artist { display: block; justify-self: start; max-width: 100%; position: relative; margin: 6px -8px 0; padding-inline: 12px 42px; border-radius: 15px; overflow: hidden; color: var(--text); font-size: 33px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n.swap { animation: swap 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes swap { from { opacity: 0; transform: translateY(27px); } }\n.line { appearance: none; display: block; width: 100%; height: 36px; margin: 0; background: linear-gradient(to left, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)) center / 100% 6px no-repeat; cursor: pointer; }\n[dir='ltr'] .line { background-image: linear-gradient(to right, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)); }\n.line::-webkit-slider-thumb { appearance: none; width: 22.5px; height: 22.5px; border-radius: 50%; background: var(--text); transform: scale(0); transition: transform 0.15s; }\n.line:is(:hover, :focus-visible)::-webkit-slider-thumb { transform: none; }\n.time { display: grid; grid-template-columns: auto 1fr auto; gap: 21px; align-items: center; margin-top: 18px; color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n.controls { display: grid; grid-template-columns: 1fr auto 1fr; gap: 24px; align-items: center; margin-top: 12px; }\n[data-do='like'][aria-pressed='true'] svg { fill: currentColor; }\n.transport { display: flex; align-items: center; gap: 27px; }\n.transport button { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 50%; transition: background 0.15s, color 0.15s, transform 0.15s; }\n.transport button:not(.play):hover { background: rgb(255 255 255 / 0.13); }\n.transport svg { width: 45px; height: 45px; fill: currentColor; stroke: none; }\n.transport .play { width: 99px; height: 99px; background: var(--light); color: var(--on-light); }\n.play:hover { transform: scale(1.06); }\n.play:active { transform: scale(0.95); }\n.playing .if-paused, #selah:not(.playing) .if-playing { display: none; }\n/* Each button stands by what it is about: what is felt for the song by its name, the sound by the\n   volume, and what is seen on the other side. */\n.feel button::after { margin-bottom: 7.5px; }\n.feel { grid-area: 1 / 2 / 3; display: flex; gap: 15px; }\n.feel button { display: grid; place-items: center; width: 84px; height: 84px; border-radius: 50%; background: rgb(255 255 255 / 0.08); transition: background 0.15s, color 0.15s, transform 0.15s; }\n.feel button:hover { background: rgb(255 255 255 / 0.17); }\n.feel button:active { transform: scale(0.92); }\n.feel button[aria-pressed='true'] { background: color-mix(in oklch, var(--light) 24%, transparent); color: var(--light); }\n.feel svg { width: 42px; height: 42px; }\n.tools { display: flex; gap: 6px; margin-inline-start: -10px; }\n:is(.tools, .volume) button { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 50%; transition: background 0.15s, color 0.15s; }\n:is(.tools button, [data-do='sound']) { color: var(--soft); }\n:is(.tools, .volume) button:hover { background: rgb(255 255 255 / 0.13); color: var(--text); }\n:is(.tools, .volume) button:is([aria-pressed='true'], [aria-expanded='true']) { color: var(--light); }\n/* Their names, for whoever points at them */\n:is(.feel, .tools, .volume) button { position: relative; }\n:is(.feel, .tools, .volume) button::after { content: attr(aria-label); position: absolute; z-index: 3; bottom: 100%; left: 50%; padding: 6px 15px 7.5px; border-radius: 15px; background: rgb(0 0 0 / 0.82); color: #fff; font-size: 20.25px; font-weight: 500; line-height: 1.2; white-space: nowrap; opacity: 0; transform: translate(-50%, 6px); transition: opacity 0.14s, transform 0.14s; pointer-events: none; }\n:is(.feel, .tools, .volume) button:is(:hover, :focus-visible):not([aria-expanded='true'])::after { opacity: 1; transform: translate(-50%, 0); transition-delay: 0.12s; }\n\n/* The volume: always in sight, with its number */\n.volume { display: flex; align-items: center; gap: 12px; justify-self: end; width: min(420px, 100%); }\n.volume output { flex: none; width: 3.1em; font-size: 25.5px; font-weight: 700; font-variant-numeric: tabular-nums; text-align: end; }\n.silent .if-heard, #selah:not(.silent) .if-silent { display: none; }\n/* and large for a moment while it changes */\n#flash { position: absolute; z-index: 4; top: 50%; left: 50%; padding: 6px 51px 15px; border-radius: 51px; background: rgb(0 0 0 / 0.55); font-size: 126px; font-weight: 900; font-stretch: 75%; line-height: 1.15; opacity: 0; transform: translate(-50%, -50%) scale(0.92); transition: opacity 0.35s, transform 0.35s; pointer-events: none; }\n#flash.on { opacity: 1; transform: translate(-50%, -50%); transition-duration: 0.08s; }\n\n/* What comes next, under the screen on the side */\n#upnext { position: absolute; top: calc(var(--screen) * 0.5625 * 0.845 + 33px); inset-inline-end: 36px; display: grid; gap: 3px; width: calc((100vw - var(--screen)) / 2 - 84px); text-align: start; transition: opacity 0.3s; }\n#upnext small { color: var(--soft); font-size: 21px; }\n#upnext b { text-align: var(--text-side); display: -webkit-box; overflow: hidden; font-size: 25.5px; line-height: 1.25; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n/* Subtitles: what was said already is bright, and the rest waits. #subs is the part of the\n   picture that is seen, and they stay whole in it wherever they were dragged and whatever\n   their size: --x is the place of their middle, --y is 0 at the top and 1 at the bottom. */\n#subs { --room: 0px; position: absolute; z-index: 4; inset: var(--bars, 0%) var(--sides, 0%) var(--low, 0%); container-type: size; pointer-events: none; }\n#sub { --size: 1; --low: calc(100cqh - 100% - var(--screen) * 0.028); --want: var(--low); position: absolute; top: 0; left: 0; width: max-content; max-width: 88cqw; padding: 0.22em 0.7em 0.32em; border-radius: 0.5em; background: rgb(8 9 12 / 0.8); font-size: max(18px, calc(clamp(25.5px, var(--screen) * 0.0275, 87px) * var(--size))); font-weight: 600; line-height: 1.32; text-align: center; translate: clamp(1cqw, var(--x, 0.5) * 100cqw - 50%, 99cqw - 100%) max(0px, min(var(--want), 100cqh - 100% - var(--room))); pointer-events: auto; cursor: grab; touch-action: none; transition: translate 0.35s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#sub.placed { --want: calc((100cqh - 100%) * var(--y)); }\n#sub p { text-wrap: balance; }\n#sub span { color: rgb(255 255 255 / 0.46); }\n#sub .said { color: #fff; }\n/* Under the mouse they show that they can be moved, and made larger from every corner */\n#sub::after { content: ''; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 2.25px rgb(255 255 255 / 0.55); opacity: 0; transition: opacity 0.15s; pointer-events: none; }\n#sub i { position: absolute; z-index: 1; width: 39px; height: 39px; margin: -13px; opacity: 0; transition: opacity 0.15s; cursor: nwse-resize; }\n#sub i::after { content: ''; position: absolute; inset: 10.5px; border-radius: 50%; background: #fff; box-shadow: 0 1.5px 9px rgb(0 0 0 / 0.5); transition: transform 0.15s; }\n#sub i:hover::after { transform: scale(1.25); }\n#sub i:nth-of-type(1) { top: 0; left: 0; }\n#sub i:nth-of-type(2) { top: 0; left: 100%; cursor: nesw-resize; }\n#sub i:nth-of-type(3) { top: 100%; left: 100%; }\n#sub i:nth-of-type(4) { top: 100%; left: 0; cursor: nesw-resize; }\n#sub:hover::after, #sub:hover i, .holding #sub::after, .holding #sub i { opacity: 1; }\n.big.quiet:not(.holding) #sub { cursor: none; }\n.big.quiet:not(.holding) #sub::after, .big.quiet:not(.holding) #sub i { opacity: 0; }\n.holding #sub { cursor: grabbing; transition: none; }\n/* a line down the middle, when they are exactly on it */\n#subs::before { content: ''; position: absolute; inset: 0 calc(50% - 1.13px); background: linear-gradient(transparent, rgb(255 255 255 / 0.5) 20% 80%, transparent); opacity: 0; }\n.holding.centred #subs::before { opacity: 1; }\n.offering #subs { --room: calc(var(--screen) * 0.228); }\n.big #subs { inset: calc((var(--screen) * 0.5625 - 100vh) / 2) calc((var(--screen) - 100vw) / 2); }\n.big #sub { --low: calc(94cqh - 100%); }\n.big:not(.quiet) #subs { --room: calc(393px + 6vh); }\n.big.offering #subs { --room: calc(375px + 22vw * 0.5625 + 6vh); }\n.big.holding #subs { --room: 0px; }\n.big.holding #deck { opacity: 0; }\n.mini #subs { inset: 0; }\n.mini #sub { --x: 0.5 !important; --size: 1 !important; --want: calc(100cqh - 100% - 15px); pointer-events: none; }\n.mini:hover #subs { opacity: 0; }\n\n/* Before the end of a song: what comes next, and two other ways to go on */\n#offers { --gap: clamp(15px, calc(var(--screen) * 0.016), 36px); position: absolute; z-index: 4; inset: auto var(--sides, 0%) var(--low, 0%); display: flex; justify-content: center; gap: var(--gap); padding: calc(var(--screen) * 0.09) 5% calc(var(--screen) * 0.022); border-radius: 0 0 27px 27px; background: linear-gradient(transparent, rgb(0 0 0 / 0.86) 62%); opacity: 0; pointer-events: none; transition: opacity 0.5s; }\n.offering #offers { opacity: 1; pointer-events: auto; }\n#offers button { flex: 0 1 calc(var(--screen) * 0.2); text-align: start; opacity: 0.72; transform: translateY(39px); transition: opacity 0.3s, transform var(--move); }\n.offering #offers button { transform: none; }\n.offering #offers button:nth-child(2) { transition-delay: 0s, 0.07s; }\n.offering #offers button:nth-child(3) { transition-delay: 0s, 0.14s; }\n#offers button:is(:hover, :focus-visible, [aria-pressed='true']) { opacity: 1; }\n#offers i { position: relative; display: block; overflow: hidden; aspect-ratio: 16 / 9; margin-bottom: 13.5px; border-radius: 18px; box-shadow: 0 0 0 0 var(--light); transition: box-shadow 0.25s; }\n#offers button:not([aria-pressed='true']):hover i { box-shadow: 0 0 0 3px rgb(255 255 255 / 0.55); }\n#offers [aria-pressed='true'] i { box-shadow: 0 0 0 4.5px var(--light); }\n#offers img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The time that is left, on the one that comes next */\n#offers i::after { content: ''; position: absolute; inset: auto 0 0; height: 7.5px; background: linear-gradient(var(--light) 0 0) right / var(--left, 0%) 100% no-repeat rgb(0 0 0 / 0.55); opacity: 0; transition: background-size 0.3s linear, opacity 0.25s; }\n[dir='ltr'] #offers i::after { background-position: left; }\n#offers [aria-pressed='true'] i::after { opacity: 1; }\n#offers :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#offers b { font-size: clamp(21px, calc(var(--screen) * 0.0165), 37.5px); line-height: 1.25; color: #fff; }\n#offers span { color: rgb(255 255 255 / 0.72); font-size: clamp(18.75px, calc(var(--screen) * 0.013), 28.5px); }\n\n#upnext:hover b { text-decoration: underline; text-underline-offset: 6px; }\n@media (max-width: 1620px) { :is(#upnext, #us) { display: none; } }\n\n/* A song that is still loading */\n.waiting .play { animation: breathe 0.8s infinite alternate ease-in-out; }\n@keyframes breathe { to { opacity: 0.55; } }\n/* Lyrics: the screen steps aside */\n#lyrics { position: absolute; top: 0; inset-inline-start: 5vw; width: 37vw; height: calc(var(--screen) * 0.5625); overflow: hidden; opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); mask: linear-gradient(transparent, #000 14% 82%, transparent); transition: opacity 0.4s, transform var(--move), visibility 0s 0.4s; }\n#lines { transition: transform 0.6s cubic-bezier(0.25, 0.9, 0.25, 1); }\n#lines p { text-align: var(--text-side); padding: 10.5px 0; font-size: clamp(36px, 3vw, 66px); font-weight: 800; font-stretch: 75%; line-height: 1.1; text-wrap: balance; color: rgb(255 255 255 / 0.32); transition: color 0.35s; cursor: pointer; }\n#lines p[data-part]:not(:first-child) { margin-top: 0.6em; }\n#lines p.past { color: rgb(255 255 255 / 0.5); }\n#lines p.on { color: var(--text); }\n#lyrics.plain { overflow-y: auto; scrollbar-width: none; }\n#lyrics.plain p { padding: 3px 0; font-size: 33px; font-weight: 500; font-stretch: 100%; color: var(--text); cursor: default; }\n#lyrics.untimed p { padding: 7.5px 0; font-size: 39px; cursor: pointer; }\n#lyrics.untimed p:hover { color: var(--light); }\n#lyrics.none p { margin-top: 20%; color: var(--soft); cursor: default; }\n#lyrics.none { mask: none; }\n#about { position: absolute; top: calc(var(--screen) * 0.5625 + 3px); inset-inline-start: 5vw; display: flex; align-items: center; gap: 6px; color: var(--soft); font-size: 20.25px; opacity: 0; visibility: hidden; }\n.sing #about { opacity: 1; visibility: visible; }\n#about button { min-height: 54px; padding: 0 18px; border-radius: 148.5px; }\n#about button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.sing #lyrics { opacity: 1; visibility: visible; transform: none; transition: opacity 0.5s 0.15s, transform var(--move); }\n.aside #wall { transform: translateX(calc(-22vw * var(--side))) scale(0.74); }\n.aside :is(#floor, #upnext, #us) { opacity: 0; pointer-events: none; }\n.aside.big #wall { transform: translateY(-50%); }\n.aside .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n\n/* Big screen */\n.big { --screen: max(100vw, calc(100vh * 16 / 9)); }\n.big #now { inset: 0; }\n.big #wall { top: 50%; transform: translateY(-50%); transition: none; }\n.big #stage { border-radius: 0; }\n.big .tv { border-radius: 0; }\n/* Here the picture of the song would cover everything for a moment, over a video that already\n   plays. So one video goes dark and the next one comes out of the dark. */\n.big.started .tv { display: none; }\n.big #stage.live { transition: opacity 0.3s; }\n.big .tv:not([data-pos='0']), .big :is(#floor, #upnext, #us, #halo, #light, #shade) { display: none; }\n.big :is(#lyrics, #about) { visibility: hidden; }\n.big header { opacity: 0; pointer-events: none; }\n.big #deck { width: min(1650px, calc(100vw - 120px)); bottom: 51px; }\n.big.quiet { cursor: none; }\n.big.quiet #deck { opacity: 0; transform: translate(-50%, 45px); }\n.big #now::after { content: ''; position: absolute; pointer-events: none; inset: 40% 0 0; background: linear-gradient(transparent, rgb(0 0 0 / 0.7)); transition: opacity 0.4s; }\n.big.quiet #now::after { opacity: 0; }\n.big #deck { z-index: 2; }\n/* The ideas stand above the buttons, in one place whether the buttons are in sight or not. */\n.big #offers { inset: auto 0 calc((var(--screen) * 0.5625 - 100vh) / 2); padding: 16vh 5% 264px; border-radius: 0; }\n.big #offers button { flex-basis: min(450px, 21vw); }\n.big.offering #names { visibility: hidden; }\n.big.offering #now::after { display: none; } /* they bring their own shade */\n\n/* The panel for the sound and for the settings. It stands beside the screen, never on it. */\n/* Deep and calm: a dark glass that takes a breath of color from the song, as all of the room does. */\n#panel { --raised: rgb(255 255 255 / 0.055); --lifted: rgb(255 255 255 / 0.12); --light: oklch(0.8 0.105 var(--hue)); --on-light: oklch(0.2 0.045 var(--hue)); --text: oklch(0.965 0.008 var(--hue)); --soft: oklch(0.74 0.022 var(--hue)); position: absolute; z-index: 6; top: 9px; inset-inline-start: 4vw; display: grid; gap: 21px; align-content: start; width: var(--panel); max-height: calc(100vh - 90px - 201px); padding: 24px 36px 24px; overflow-y: auto; scrollbar-width: none; border-radius: 45px; background: radial-gradient(120% 60% at 85% 0%, oklch(0.36 0.075 var(--hue) / 0.85), transparent 70%), linear-gradient(oklch(0.225 0.03 var(--hue)), oklch(0.165 0.018 var(--hue))); color: var(--text); box-shadow: 0 45px 135px rgb(0 0 0 / 0.5), inset 0 1.5px 0 rgb(255 255 255 / 0.13), inset 0 0 0 1.5px rgb(255 255 255 / 0.055); opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n.open #panel { opacity: 1; visibility: visible; transform: none; transition: opacity 0.35s 0.08s, transform var(--move); }\n.open :is(#lyrics, #about) { opacity: 0; visibility: hidden; }\n#panel > header { all: unset; display: flex; align-items: center; gap: 3px; margin-bottom: -8px; }\n#panel h2 { flex: 1; font-size: 42px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n#panel h3 { margin: 0 0 12px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n#panel > header button { display: grid; color: var(--soft); place-items: center; width: 66px; height: 66px; margin-inline-end: -10px; border-radius: 50%; }\n#panel > header button:is(:hover, [aria-expanded='true']) { color: var(--text); }\n#panel > header button:hover { background: rgb(255 255 255 / 0.14); }\n#panel > header .leave { width: 60px; height: 60px; margin-inline: -2px 18px; background: var(--lifted); color: var(--text); transition: background 0.2s; }\n#panel > header .leave:hover { background: rgb(255 255 255 / 0.2); color: var(--text); }\n.leave svg { transition: transform 0.25s; }\n#panel .leave svg { width: 30px; height: 30px; stroke-width: 2.4; }\n#panel .leave:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n[dir='ltr'] #panel .leave svg { scale: -1 1; }\n.open #return { visibility: hidden; opacity: 0; } /* the panel has its own */\n#panel section { display: grid; gap: 21px; }\n#wave { width: 100%; height: 144px; color: var(--light); }\n.presets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }\n.presets button, .choices button { border-radius: 24px; background: var(--raised); transition: background 0.2s, color 0.2s; }\n.presets button { display: grid; justify-items: center; gap: 7.5px; padding: 16.5px 6px 13.5px; }\n.presets svg { width: 78px; height: 36px; stroke-width: 2.4; }\n:is(.presets, .choices) button:hover { background: var(--lifted); }\n:is(.presets, .choices) button[aria-pressed='true'] { background: rgb(255 255 255 / 0.16); color: var(--text); font-weight: 700; }\n.presets button[aria-pressed='true'] { box-shadow: inset 0 0 0 2.25px var(--light); }\n.presets button[aria-pressed='true'] svg { color: var(--light); }\n.choices { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; }\n.choices button { min-height: 69px; }\n.device { display: flex; align-items: center; gap: 18px; width: 100%; min-height: 72px; text-align: start; }\n.device i { flex: none; width: 15px; height: 15px; border-radius: 50%; background: var(--light); }\n.device b { flex: 1; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }\n.device span { color: var(--soft); }\n.device:hover span { color: var(--text); }\n.lost .device i { background: #ffb224; }\n#devices { display: grid; }\n#devices button { display: flex; align-items: center; justify-content: space-between; min-height: 69px; margin: 0 -10px; padding: 0 15px; border-radius: 19.5px; text-align: start; }\n#devices button:hover { background: var(--lifted); }\n#devices small { margin-inline-start: 15px; color: var(--soft); font-size: 21px; }\n#devices svg { width: 30px; height: 30px; color: var(--light); }\n#devices button:not([aria-pressed='true']) svg { display: none; }\n.row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-height: 81px; cursor: pointer; }\n.rows { display: grid; padding: 6px 24px; border-radius: 30px; background: var(--raised); }\n.rows .row + .row { border-top: 1.5px solid rgb(255 255 255 / 0.06); }\ninput[role='switch'] { appearance: none; position: relative; flex: none; width: 69px; height: 40.5px; margin: 0; border-radius: 21px; background: rgb(255 255 255 / 0.16); cursor: pointer; transition: background 0.2s; }\ninput[role='switch']::before { content: ''; position: absolute; top: 4.5px; inset-inline-start: 4.5px; width: 31.5px; height: 31.5px; border-radius: 50%; background: #fff; box-shadow: 0 1.5px 6px rgb(0 0 0 / 0.35); transition: inset-inline-start 0.2s cubic-bezier(0.3, 1.3, 0.6, 1); }\ninput[role='switch']:checked { background: oklch(0.66 0.125 var(--hue)); }\ninput[role='switch']:checked::before { inset-inline-start: 33px; }\n.keys { display: flex; flex-wrap: wrap; gap: 12px 21px; color: var(--soft); font-size: 21px; }\n.keys li { display: flex; align-items: center; gap: 10.5px; }\n.keys .credits { width: 100%; justify-content: center; font-size: 18.75px; opacity: 0.75; }\nkbd { font: inherit; }\n.keys kbd { display: grid; place-items: center; min-width: 45px; height: 42px; padding: 0 12px; border-radius: 12px; background: var(--lifted); box-shadow: inset 0 -3px 0 rgb(0 0 0 / 0.28); color: var(--text); font-size: 19.5px; font-weight: 600; }\n\n/* When something is wrong. The colors always mean the same. */\n[data-level] { --lamp: #7b7f8a; }\n[data-level='ok'] { --lamp: #34d17c; }\n[data-level='warn'] { --lamp: #ffb224; }\n[data-level='bad'] { --lamp: #ff5a4f; }\n#trouble { display: flex; align-items: center; justify-content: space-between; gap: 21px; padding: 18px 24px; border-radius: 24px; background: color-mix(in srgb, var(--lamp) 16%, transparent); color: var(--text); font-size: 22.5px; line-height: 1.4; animation: swap 0.4s; }\n#trouble button { flex: none; min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: var(--lamp); color: #16120a; font-weight: 700; }\n/* The same light on the button that opens the settings */\n[data-do='settings'] { position: relative; }\n[data-do='settings']:is([data-level='warn'], [data-level='bad'])::after { content: ''; position: absolute; top: 6px; inset-inline-end: 6px; width: 15px; height: 15px; border: 3px solid var(--room); border-radius: 50%; box-sizing: content-box; background: var(--lamp); }\n\n.row > svg { flex: none; width: 37.5px; height: 37.5px; color: var(--soft); transition: color 0.3s; }\n.row:has(input:checked) > svg { color: var(--text); }\n#orb { fill: currentColor; }\n.row > span { flex: 1; font-size: 25.5px; }\n.row > span small { display: block; overflow: hidden; color: var(--soft); font-size: 20.25px; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }\n#account { cursor: default; }\n.row .choices { flex: none; gap: 3px; padding: 4.5px; border-radius: 19.5px; background: var(--raised); }\n.row .choices button { min-height: 51px; padding: 0 19.5px; border-radius: 15px; background: none; color: var(--soft); font-size: 21.75px; }\n.row .choices button:hover { background: none; color: var(--text); }\n.row .choices button[aria-pressed='true'] { background: rgb(255 255 255 / 0.17); color: var(--text); box-shadow: 0 3px 12px rgb(0 0 0 / 0.25), inset 0 1.5px 0 rgb(255 255 255 / 0.1); }\n.calm { flex: none; min-height: 57px; padding: 0 27px; border-radius: 18px; background: var(--raised); font-size: 21.75px; font-weight: 600; transition: background 0.2s; }\n.calm:hover { background: var(--lifted); }\n\n.enter > *, .enter .row { animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n.enter > :nth-child(2) { animation-delay: 0.06s; }\n.enter > :nth-child(3) { animation-delay: 0.1s; }\n.enter > :nth-child(4) { animation-delay: 0.2s; }\n.enter > :nth-child(5) { animation-delay: 0.25s; }\n.enter > :nth-child(6) { animation-delay: 0.3s; }\n.enter .row:nth-child(2) { animation-delay: 0.14s; }\n.enter .row:nth-child(3) { animation-delay: 0.18s; }\n.enter .row:nth-child(4) { animation-delay: 0.22s; }\n@keyframes enter { from { opacity: 0; transform: translateY(24px); } }\n.big #panel { top: 6vh; max-height: 60vh; }\n\n/* --- Home: one large picture, and rows under it --- */\n#home { inset: 0; --side-room: var(--edge); --top: clamp(375px, 47vh, 780px); }\n#home[inert] { transform: scale(1.03); }\n#hero { position: absolute; z-index: 0; inset: 0; }\n/* The picture fills the whole window. It is darker where the words are, and under the rows. */\n#hero-picture { position: absolute; inset: 0; }\n#hero-picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 22%; opacity: 0; transform: scale(1.06); transition: opacity 0.6s, transform 1.8s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#hero-picture .on { opacity: 1; transform: none; }\n#hero::before { --dark: color-mix(in oklch, var(--room) 72%, #000); content: ''; position: absolute; z-index: 1; inset: 0; background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to left, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n[dir='ltr'] #hero::before { background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to right, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n#hero-text { position: absolute; z-index: 2; inset-inline-start: var(--side-room); bottom: calc(100% - var(--top) + 21px); width: min(46vw, 960px); }\n#hero-label { display: block; margin-bottom: 12px; color: var(--light); font-size: 22.5px; font-weight: 600; }\n#hero-title { display: -webkit-box; overflow: hidden; padding-bottom: 0.1em; text-align: var(--text-side); font-size: clamp(57px, min(5.4vw, 9.500vh), 132px); font-weight: 900; font-stretch: 62.5%; line-height: 0.98; text-shadow: 0 3px 45px rgb(0 0 0 / 0.4); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#hero.long #hero-title { font-size: clamp(45px, min(3.9vw, 7vh), 96px); line-height: 1.02; }\n#hero-artist { display: block; position: relative; max-width: 100%; margin: 3px -8px 0; padding-inline: 12px 42px; border-radius: 15px; overflow: hidden; color: var(--text); font-size: 30px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n#hero-artist:empty { visibility: hidden; }\n#hero .row { justify-content: start; gap: 15px; margin-top: 18px; cursor: default; }\n#hero-play { display: flex; align-items: center; gap: 12px; height: 72px; padding: 0 36px 0 42px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-size: 27px; font-weight: 700; transition: transform 0.15s, background 0.5s; }\n#hero-play:hover { transform: scale(1.04); }\n#hero-play svg { fill: currentColor; stroke: none; margin-inline-start: -8px; }\n#hero-extras .extras { opacity: 1; gap: 9px; }\n#hero-extras .extras button { width: 72px; height: 72px; background: rgb(255 255 255 / 0.12); color: var(--text); }\n#hero-extras .extras button:hover { background: rgb(255 255 255 / 0.22); }\n/* Behind the picture nothing is seen. */\n.at-home.pictured:not(.nothing) :is(#light, #shade) { visibility: hidden; }\n\n#rows { position: absolute; z-index: 1; inset: calc(var(--top) + 3px) 0 0; overflow: hidden auto; scrollbar-width: none; padding: 12px 0 66px; mask: linear-gradient(transparent, #000 27px); }\n.started:not(.undocked) #rows { padding-bottom: calc(var(--bar) + 120px); }\n/* Only the rows in sight are worked on. */\n#rows { --card: clamp(285px, 17.500vw, 450px); --strip: calc((var(--card) - 27px) * 0.5625 + 42px); }\n#rows section { position: relative; margin-bottom: 18px; }\n#rows section:not(.genres) { content-visibility: auto; contain-intrinsic-block-size: calc(var(--strip) + 51px); }\n#rows h2 { display: flex; align-items: center; gap: 9px; min-height: 51px; padding-inline: var(--side-room); font-size: 28.5px; font-weight: 700; }\n#rows ul { min-height: var(--strip); display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; padding: 6px calc(var(--side-room) - 13.5px) 9px; scroll-padding-inline: var(--side-room); }\n#rows li { position: relative; flex: none; width: var(--card); padding: 13.5px; border-radius: 30px; }\n#rows li i { position: relative; z-index: 0; display: block; overflow: hidden; aspect-ratio: 16 / 9; border-radius: 19.5px; background: rgb(255 255 255 / 0.07); }\n.card { cursor: pointer; }\n.card.at { background: rgb(255 255 255 / 0.11); }\n.card img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.card i::after { content: ''; position: absolute; z-index: 2; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 3.75px var(--light); opacity: 0; }\n.card.at i::after { opacity: 1; }\n/* How much of it was played */\n.card em { position: absolute; z-index: 2; inset: auto 31.5px 25.5px; height: 6px; border-radius: 13.5px; background: linear-gradient(var(--light) 0 0) right / var(--done) 100% no-repeat rgb(0 0 0 / 0.6); }\n[dir='ltr'] .card em { background-position: left; }\n/* The name stands on the picture itself. */\n.card > div:not(.extras) { position: absolute; z-index: 1; inset: auto 13.5px 13.5px; overflow: hidden; padding: 57px 19.5px 13.5px; border-radius: 0 0 19.5px 19.5px; background: linear-gradient(transparent, rgb(0 0 0 / 0.84) 62%); }\n.card.half > div:not(.extras) { padding-bottom: 28.5px; }\n.card :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.card b { color: #fff; font-size: 24px; line-height: 1.25; }\n.card span { color: rgb(255 255 255 / 0.74); font-size: 19.5px; line-height: 1.35; }\n.card small { position: absolute; z-index: 2; top: 25.5px; inset-inline-start: 25.5px; padding: 4.5px 13.5px; border-radius: 12px; background: rgb(0 0 0 / 0.72); color: #fff; font-size: 19.5px; font-weight: 600; }\n.card .extras { position: absolute; z-index: 2; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.card:is(:hover, :focus-within) .extras { opacity: 1; }\n.card .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.card .extras button:hover { background: var(--light); color: var(--on-light); }\n.ghost i { animation: breathe 0.9s infinite alternate ease-in-out; }\n.failed { display: none; }\n.all { display: grid; place-items: center; width: 51px; height: 51px; border-radius: 50%; color: var(--soft); opacity: 0; transition: opacity 0.2s, background 0.15s; }\nsection:hover > h2 .all, .all:focus-visible { opacity: 1; }\n.all:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.all svg { width: 28.5px; height: 28.5px; }\n.all .solid { fill: currentColor; stroke: none; }\n.turn { position: absolute; z-index: 3; top: calc(64.5px + clamp(258px, calc(17.500vw - 27px), 423px) * 0.28 - 34.5px + 13.5px); display: grid; place-items: center; width: 69px; height: 69px; border-radius: 50%; background: rgb(0 0 0 / 0.78); color: #fff; opacity: 0; pointer-events: none; transition: opacity 0.2s, background 0.15s; }\n.turn.after { inset-inline-end: 21px; }\n.turn.before { inset-inline-start: 21px; }\n.turn.before svg, [dir='ltr'] .turn.after svg { transform: scaleX(-1); }\n[dir='ltr'] .turn.before svg { transform: none; }\nsection.has-after:hover .turn.after, section.has-before:hover .turn.before { opacity: 1; pointer-events: auto; }\n.turn:hover { background: var(--light); color: var(--on-light); }\n.genres > div { display: flex; flex-wrap: wrap; gap: 10.5px; padding: 9px var(--side-room) 18px; }\n.genres button { min-height: 60px; padding: 0 21px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.genres button:hover { background: var(--light); color: var(--on-light); }\n#offline { position: absolute; inset: 0; display: none; align-content: center; justify-items: center; gap: 24px; color: var(--soft); font-size: 30px; text-align: center; }\n.nothing #offline { display: grid; }\n.nothing #rows { visibility: hidden; }\n#offline button { min-height: 72px; padding: 0 36px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-weight: 700; }\nnav [data-view='search'] { display: grid; place-items: center; padding: 0 19.5px; }\nnav [data-view='search'] svg { width: 31.5px; height: 31.5px; }\n\n/* The song that plays, at the foot of every other place. There is no bar and no box: the lists go down into\n   the dark, as the picture of the home does, and the song stands there with a name, a round light button and\n   a line, like everything else here. The picture is the real video, moved there. */\n#dock { position: absolute; z-index: 4; inset: auto 0 0; display: none; align-items: center; gap: 30px; height: var(--bar); padding: 33px var(--edge) 45px; animation: rise 0.5s; }\n@keyframes rise { from { opacity: 0; } }\n#dock::before { content: ''; position: absolute; z-index: -1; inset: -110px 0 0; background: linear-gradient(transparent, color-mix(in srgb, var(--floor) 72%, transparent) 32%, color-mix(in srgb, var(--floor) 96%, transparent) 56%, var(--floor) 70%); pointer-events: none; }\n.away.started:not(.undocked) #dock { display: flex; }\n#dock .song { display: flex; flex: 0 1 auto; align-items: center; gap: 30px; max-width: 48%; height: 100%; text-align: start; }\n#dock .peek { flex: none; width: var(--pic); aspect-ratio: 16 / 9; border-radius: 19.5px; }\n#dock .song > span { min-width: 0; }\n#dock :is(b, small) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#dock b { font-size: clamp(36px, var(--pic) * 0.193, 51px); font-weight: 900; font-stretch: 62.5%; line-height: 1.2; }\n#dock small { color: var(--soft); font-size: clamp(21.75px, var(--pic) * 0.097, 25.5px); font-weight: 500; line-height: 1.35; }\n#dock .turns { display: flex; flex: none; align-items: center; gap: 12px; margin-inline-start: 24px; }\n#dock button:not(.song) { display: grid; flex: none; place-items: center; width: 72px; height: 72px; border-radius: 50%; background: rgb(255 255 255 / 0.12); transition: background 0.2s, color 0.2s, transform 0.15s; }\n#dock button:not(.song, .play):hover { background: rgb(255 255 255 / 0.22); }\n#dock .play { background: var(--light) !important; color: var(--on-light); }\n#dock .play:hover { transform: scale(1.06); }\n#dock .turns button:active { transform: scale(0.94); }\n#dock svg { width: 36px; height: 36px; fill: currentColor; stroke: none; }\n#dock .ends { display: flex; flex: none; gap: 3px; margin-inline-end: -9px; }\n#dock .ends button { width: 60px; height: 60px; background: none; color: var(--soft); }\n#dock .ends button:hover { color: var(--text); }\n#dock .ends svg { width: 31.5px; height: 31.5px; fill: none; stroke: currentColor; stroke-width: 1.8; }\n#dock .shift .to-window { fill: currentColor; stroke: none; }\n/* How far it is (ui/bar.js). What is lit is moved and not drawn. */\n#dock .track { display: flex; flex: 1; align-items: center; gap: 24px; min-width: 0; margin-inline-start: 24px; color: var(--soft); font-size: 22.5px; font-variant-numeric: tabular-nums; }\n#way { position: relative; flex: 1; height: 60px; cursor: pointer; touch-action: none; }\n#way > div { position: absolute; inset: 26.25px 0; pointer-events: none; }\n#way .lit { overflow: hidden; border-radius: 13.5px; background: rgb(255 255 255 / 0.17); }\n#way .lit i { position: absolute; inset: 0; border-radius: inherit; background: var(--light); }\n#way .mark::after { content: ''; position: absolute; top: 50%; inset-inline-end: 0; width: 22.5px; height: 22.5px; border-radius: 50%; background: var(--text); transform: translate(calc(-50% * var(--side)), -50%); transition: scale 0.15s; }\n#way:hover .mark::after { scale: 1.2; }\n#way .ghost { opacity: 0; transition: opacity 0.2s; }\n#way .ghost::after { content: ''; position: absolute; inset: -5px auto -5px; inset-inline-end: -1px; width: 3px; border-radius: 3px; background: var(--text); opacity: 0.7; }\n.airing #way, .airing #dock-length { display: none; }\n/* The real video lies in the place of its picture. */\n/* The end of every list comes out of the dark. */\n.away.started:not(.undocked) :is(#results, #songs, #page, #mine ul) { padding-bottom: calc(var(--bar) + 120px); }\n.away.started:not(.undocked) :is(#toast, #tip) { bottom: calc(var(--bar) + 27px); }\n/* In a narrow window the line goes over the song. */\n@media (max-width: 1590px) {\n  #selah:not(.airing) #dock .track span { display: none; }\n  #dock .song { flex: 1; max-width: none; }\n  #dock .turns { margin-inline-start: 0; }\n}\n\n/* Or a card that floats, if that was chosen: the card of the lists, larger, and what is in it plays. */\n/* Where the listener put it: --dock-x from left to right, --dock-y from the bottom up. Then it\n   floats over everything, and nothing makes room for it. */\n/* Beside the results and under the songs of a list, never over them */\n\n/* --- Search --- */\n#search { display: grid; grid-template-rows: auto 1fr; padding: 3vh max(7vw, 36px) 0; transform: none; }\n#search[inert] { transform: translateY(-24px); }\n#field { display: flex; align-items: center; gap: 21px; width: min(930px, 100%); height: 90px; margin-bottom: 21px; padding: 0 33px; border-radius: 30px; background: rgb(255 255 255 / 0.09); cursor: text; transition: background 0.2s; }\n#field:focus-within { background: rgb(255 255 255 / 0.14); }\n#field svg { flex: none; color: var(--soft); }\n#query { flex: 1; min-width: 0; padding: 0; border: 0; outline: 0; text-align: var(--text-side); background: none; font-size: 36px; font-weight: 700; line-height: 1.4; caret-color: var(--light); }\n/* An empty field has no language of its own, so it follows the page. */\n[dir='rtl'] :is(#query, #mine input):placeholder-shown { direction: rtl; }\n#query::selection { background: color-mix(in oklch, var(--light) 38%, transparent); }\n#query::placeholder { color: var(--soft); font-weight: 500; }\n#results { overflow-y: auto; scrollbar-width: none; margin: 0 -14px; padding-bottom: 45px; }\n#results li { display: grid; grid-template-columns: 186px 1fr auto auto; gap: 30px; align-items: center; padding: 13.5px 21px; border-radius: 30px; cursor: pointer; }\n#results img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 16.5px; }\n#results li > div, #songs li > div { overflow: hidden; text-align: start; }\n#small p { text-align: start; }\n:is(#results, #songs, #small, .device) b { text-align: var(--text-side); }\n#results b, #songs b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results b { display: block; font-size: 33px; font-weight: 700; line-height: 1.2; }\n#results span { color: var(--soft); }\n#results li[aria-selected='true'] { grid-template-columns: 258px 1fr auto auto; background: rgb(255 255 255 / 0.11); }\n#results li[aria-selected='true'] b { font-size: 39px; font-weight: 800; }\n#results .sign { display: flex; align-items: center; justify-content: center; gap: 4.5px; width: 72px; height: 72px; border-radius: 50%; background: var(--light); color: var(--on-light); transition: transform 0.2s; }\n#results li:hover .sign { transform: scale(1.08); }\n#results .sign svg { width: 37.5px; height: 37.5px; fill: currentColor; }\n/* Three bars that move with nothing: only a sign that this song plays */\n#results .sounds { background: none; color: var(--light); }\n#results .sounds b { width: 7.5px; height: 33px; border-radius: 4.5px; background: currentColor; transform-origin: bottom; animation: sounds 0.9s infinite alternate ease-in-out; }\n#results .sounds b:nth-child(2) { animation-duration: 0.62s; }\n#results .sounds b:nth-child(3) { animation-duration: 0.78s; }\n#selah:not(.playing) .sounds b { animation-play-state: paused; }\n@keyframes sounds { from { transform: scaleY(0.25); } to { transform: none; } }\n#results #hint, #songs #hint { display: block; cursor: default; background: none; }\n/* What else can be done with a song: only on the one that is pointed at */\n.extras { display: flex; gap: 3px; opacity: 0; transition: opacity 0.15s; }\n:is(#results, #songs) li:is(:hover, :focus-within) .extras, #results:not(.ideas) li[aria-selected='true'] .extras { opacity: 1; }\n.extras button { display: grid; flex: none; place-items: center; width: 63px; height: 63px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.extras button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.extras svg { width: 34.5px; height: 34.5px; }\n.extras .solid { fill: currentColor; }\n.extras [data-kind='unlike'] { color: var(--light); }\n[dir='ltr'] .extras svg { transform: scaleX(-1); }\n/* Ideas before anything was typed */\n#results.ideas { display: grid; grid-template-columns: repeat(auto-fill, minmax(345px, 1fr)); gap: 12px; align-content: start; }\n#results.ideas .title { display: block; grid-column: 1 / -1; padding: 21px 21px 3px; color: var(--soft); font-size: 28.5px; cursor: default; }\n#results.ideas li:not(.title, #hint), #results.ideas li[aria-selected='true'] { display: grid; grid-template-columns: 1fr; gap: 13.5px; align-content: start; padding: 15px 15px 21px; animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n#results.ideas li:not(.title, #hint):hover { background: rgb(255 255 255 / 0.07); }\n#results.ideas img { border-radius: 21px; }\n#results.ideas li > div { padding: 0 6px; }\n#results.ideas li { position: relative; }\n#results.ideas li > .extras { position: absolute; top: 27px; inset-inline-end: 27px; gap: 9px; padding: 0; }\n#results.ideas .extras button { width: 57px; height: 57px; background: rgb(0 0 0 / 0.72); color: #fff; }\n#results.ideas .extras button:hover { background: var(--light); color: var(--on-light); }\n#results.ideas li span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results.ideas li b, #results.ideas li[aria-selected='true'] b { font-size: 27px; font-weight: 700; font-stretch: 100%; }\n#hint { padding: 36px 21px; color: var(--soft); font-size: 30px; }\n\n/* What kind is looked for */\n#search { grid-template-rows: auto auto auto minmax(0, 1fr); isolation: isolate; }\n#results { grid-row: 4; }\n#kinds { grid-row: 2; display: flex; flex-wrap: wrap; gap: 9px; margin: -2px 0 18px; }\n#kinds button { min-height: 54px; padding: 0 22.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.08); color: var(--soft); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n#kinds button:hover { background: rgb(255 255 255 / 0.17); color: var(--text); }\n#kinds button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n/* In what order, at the other end of the row */\n#kinds [data-sort] { background: none; }\n#kinds [data-sort='new'] { margin-inline-start: auto; }\n#kinds [data-sort]:hover { background: rgb(255 255 255 / 0.1); }\n#kinds [data-sort][aria-pressed='true'] { background: rgb(255 255 255 / 0.16); color: var(--text); }\n#results .dated { display: block; overflow: hidden; unicode-bidi: normal; text-overflow: ellipsis; white-space: nowrap; } /* who made it, and then when */\n#search:has(> #results.ideas) #kinds { display: none; }\n#results { transition: opacity 0.2s; }\n#results.waiting { opacity: 0.45; }\n/* The artist whose name was typed */\n#who { grid-row: 3; display: grid; grid-template-columns: 102px minmax(0, 1fr) auto; align-items: center; gap: 27px; margin: 0 -14px 9px; padding: 13.5px 21px; border-radius: 30px; background: rgb(255 255 255 / 0.06); text-align: start; transition: background 0.15s; }\n#who[hidden] { display: none; }\n#who:is(:hover, .at) { background: rgb(255 255 255 / 0.14); }\n#who.at { box-shadow: inset 0 0 0 3.75px var(--light); }\n#who > div { overflow: hidden; }\n#who :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#who b { font-size: 36px; font-weight: 800; line-height: 1.2; }\n#who span { color: var(--soft); }\n.face { display: block; overflow: hidden; aspect-ratio: 1; border-radius: 18px; background: rgb(255 255 255 / 0.08); }\n:is(#artist, #hero-artist)::after { content: '›'; position: absolute; inset-inline-end: 15px; opacity: 0.55; transition: opacity 0.15s; }\n:is(#artist, #hero-artist):hover { color: var(--light); }\n:is(#artist, #hero-artist):hover::after { opacity: 1; }\n:is(#artist, #hero-artist).asked { opacity: 0.55; }\n.face:is(.artist, .channel) { border-radius: 50%; }\n.face img { display: block; width: 100%; height: 100%; object-fit: cover; }\n#results .face { width: 108px; justify-self: center; }\n#results li.to-page, #results li.to-page[aria-selected='true'] { grid-template-columns: 126px minmax(0, 1fr) auto; }\n#results li.to-page[aria-selected='true'] .face { width: 126px; }\n#results .to-page div > span { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.sign.go { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); }\n#results .sign.go { background: rgb(255 255 255 / 0.14); color: var(--text); }\n.sign.go svg { width: 33px; height: 33px; fill: none !important; }\n[dir='ltr'] .sign.go svg { transform: scaleX(-1); }\n\n/* The page of an artist or an album */\n.paging > :is(#kinds, #who, #results) { display: none !important; }\n#page { grid-row: 2 / 5; overflow: hidden auto; scrollbar-width: none; margin: 0 calc(-1 * max(7vw, 36px)); padding: 0 max(7vw, 36px) 60px; }\n/* The time of a song is not under the small window. */\n.paging #field { position: relative; z-index: 2; }\n#page .wide { position: absolute; z-index: -1; top: calc(-1 * 90px); left: 0; width: 100%; height: min(62vh, 960px); object-fit: cover; object-position: 50% 25%; opacity: calc(0.86 * (1 - var(--gone, 0))); mask: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to left, rgb(0 0 0 / 0.3), #000 58%); mask-composite: intersect; animation: appear 0.6s; }\n[dir='ltr'] #page .wide { mask-image: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to right, rgb(0 0 0 / 0.3), #000 58%); }\n@keyframes appear { from { opacity: 0; } }\n#page .head { display: flex; align-items: end; gap: 33px; padding: 15px 0 27px; }\n#page.channel .head > .face { border-radius: 50%; }\n#page.artist .head { min-height: min(34vh, 495px); }\n#page .head > div { flex: 1; min-width: 0; }\n#page .head > .face { flex: none; width: clamp(195px, 24vh, 330px); border-radius: 27px; box-shadow: 0 30px 75px rgb(0 0 0 / 0.45); }\n#page h1 { overflow: hidden; padding-bottom: 0.12em; font-size: clamp(60px, 6.2vw, 138px); font-weight: 900; font-stretch: 62.5%; line-height: 1; text-align: var(--text-side); text-overflow: ellipsis; text-shadow: 0 3px 45px rgb(0 0 0 / 0.5); white-space: nowrap; }\n#page:not(.artist) h1 { display: -webkit-box; font-size: clamp(48px, 3.8vw, 84px); line-height: 1.04; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#page .head p { font-size: 25.5px; text-shadow: 0 1.5px 18px rgb(0 0 0 / 0.6); }\n#page .head .do { display: flex; gap: 12px; margin-top: 18px; }\n#page .do button, #page .leave { display: grid; flex: none; place-items: center; width: 78px; height: 78px; border-radius: 50%; background: rgb(255 255 255 / 0.12); transition: background 0.15s, transform 0.15s; }\n#page .do button:hover, #page .leave:hover { background: rgb(255 255 255 / 0.24); }\n#page .do .main { background: var(--light); color: var(--on-light); }\n#page .do .main:hover { transform: scale(1.06); }\n#page .do .solid { fill: currentColor; stroke: none; }\n#page .leave { align-self: start; width: 66px; height: 66px; }\n[dir='ltr'] #page .leave svg { transform: scaleX(-1); }\n#page section { position: relative; margin-bottom: 30px; }\n#page h2 { display: flex; align-items: center; gap: 18px; min-height: 60px; font-size: 31.5px; font-weight: 700; }\n#page .more { min-height: 45px; padding: 0 18px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); color: var(--soft); font-size: 21px; font-weight: 600; }\n#page .more:hover { background: rgb(255 255 255 / 0.2); color: var(--text); }\n.tracks { margin: 0 -10px; }\n.tracks li { display: grid; grid-template-columns: 144px minmax(0, 1fr) auto 84px; align-items: center; gap: 27px; padding: 10.5px 15px; border-radius: 24px; cursor: pointer; }\n.tracks.numbered li { grid-template-columns: 51px minmax(0, 1fr) auto 84px; min-height: 87px; }\n.tracks li:hover { background: rgb(255 255 255 / 0.09); }\n.tracks li:is(:hover, :focus-within) .extras { opacity: 1; }\n.tracks img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.tracks em { color: var(--soft); font-style: normal; font-variant-numeric: tabular-nums; text-align: center; }\n.tracks div:not(.extras) { overflow: hidden; }\n.tracks div:not(.extras) > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tracks b { font-size: 27px; line-height: 1.3; }\n.tracks span { color: var(--soft); font-variant-numeric: tabular-nums; }\n.tracks li > span { text-align: end; }\n.tracks .playing-now :is(b, em) { color: var(--light); }\n.tracks .ghost { height: 102px; padding: 10.5px 15px; }\n#results .ghost { height: 129px; pointer-events: none; }\n#results .ghost i { grid-column: 1 / -1; height: 100%; border-radius: 18px; background: rgb(255 255 255 / 0.05); }\n:is(#results, .newest) .ghost i { animation: none; }\n.tracks .ghost i { grid-column: 1 / -1; height: 100%; border-radius: 18px; background: rgb(255 255 255 / 0.07); }\n.strip { display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; margin: 0 -10px; padding: 3px 0; }\n.tile { position: relative; flex: none; width: 258px; padding: 15px; border-radius: 27px; cursor: pointer; transition: background 0.15s; }\n.tile.clip { width: 354px; }\n.tile:hover { background: rgb(255 255 255 / 0.1); }\n.tile.clip .face { aspect-ratio: 16 / 9; }\n.tile > div:not(.extras) { overflow: hidden; padding: 12px 3px 0; }\n.tile :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tile.artist :is(b, span) { text-align: center; }\n.tile b { font-size: 24px; line-height: 1.3; }\n.tile span { color: var(--soft); font-size: 20.25px; }\n.tile .extras { position: absolute; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.tile:is(:hover, :focus-within) .extras { opacity: 1; }\n.tile .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.tile .extras button:hover { background: var(--light); color: var(--on-light); }\n.wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(252px, 1fr)); gap: 12px; margin: 0 -10px; }\n.wall .tile { width: auto; }\n#page .turn { top: 144px; }\n\n/* --- Library: names as large as the walls allow; pointing at one lights the room --- */\n#library { display: grid; grid-template-columns: 1.15fr 1fr; gap: 5vw; padding: 3vh max(7vw, 36px) 0; }\n#library[inert] { transform: translateY(36px); }\n#lists { display: grid; grid-template-rows: repeat(3, auto) minmax(0, 1fr); align-content: center; align-self: stretch; max-height: calc(100vh - 90px - 3vh); }\n#lists > button { display: flex; align-items: baseline; gap: 24px; width: 100%; padding: 4.5px 0; color: rgb(255 255 255 / 0.36); font-size: clamp(51px, min(5.6vw, 9.4vh), 126px); font-weight: 900; font-stretch: 62.5%; line-height: 1.02; text-align: start; white-space: nowrap; transition: color 0.3s; }\n#lists > button small { font-size: 24px; font-weight: 400; font-stretch: 100%; }\n#lists > button:hover { color: rgb(255 255 255 / 0.7); }\n#lists > button[aria-pressed='true'] { color: var(--text); }\n#lists > button:not([aria-pressed='true']) small { opacity: 0; }\n#mine { display: grid; grid-template-rows: auto minmax(0, 1fr); margin-top: 3.4vh; }\n#mine > header { all: unset; display: flex; align-items: center; gap: 27px; min-height: 72px; padding-bottom: 12px; }\n#mine h2 { font-size: 30px; font-weight: 700; white-space: nowrap; }\n.import { display: flex; align-items: center; gap: 12px; min-height: 60px; padding-inline: 18px 25.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; white-space: nowrap; transition: background 0.15s, color 0.15s; }\n.import:hover { background: var(--light); color: var(--on-light); }\n.import svg { width: 27px; height: 27px; stroke-width: 2.4; }\n#mine input { flex: 1; max-width: 540px; height: 60px; padding: 0 25.5px; border: 0; border-radius: 148.5px; outline: 3px solid var(--light); background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#mine input::placeholder { color: var(--soft); }\n#mine ul { overflow-y: auto; scrollbar-width: none; padding-bottom: 45px; mask: linear-gradient(#000 calc(100% - 51px), transparent); }\n#mine li button { display: grid; grid-template-columns: 81px 1fr auto; gap: 21px; align-items: center; width: 100%; padding: 9px 18px 9px 9px; border-radius: 21px; text-align: start; transition: background 0.15s; }\n[dir='rtl'] #mine li button { padding: 9px 9px 9px 18px; }\n#mine li button:hover { background: rgb(255 255 255 / 0.08); }\n#mine li button[aria-pressed='true'] { background: rgb(255 255 255 / 0.15); }\n#mine i { display: grid; place-items: center; overflow: hidden; color: var(--soft); aspect-ratio: 1; border-radius: 15px; background: var(--raised); }\n#mine img { display: block; width: 100%; height: 100%; object-fit: cover; scale: 1.02; }\n#mine b { overflow: hidden; font-size: 25.5px; font-weight: 600; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#mine small { color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n#songs:has(#hint) { align-self: start; } /* what an empty list says stands beside its name */\n#songs { position: relative; align-self: center; max-height: calc(100vh - 90px - 3vh); overflow-y: auto; scrollbar-width: none; padding-bottom: 6vh; }\n#songs li { display: grid; grid-template-columns: 168px 1fr auto; gap: 24px; align-items: center; padding: 12px; border-radius: 25.5px; cursor: pointer; }\n/* The buttons take the place of the length. */\n#songs li > :is(.extras, span) { grid-area: 1 / 3; justify-self: end; }\n#songs li > span { pointer-events: none; }\n#songs li:is(:hover, :focus-within) > span { opacity: 0; }\n#songs:not(.queue) li { content-visibility: auto; contain-intrinsic-size: auto 118.5px; } /* thousands of songs, and only those that are seen cost something */\n#songs li.bar { display: flex; justify-content: space-between; content-visibility: visible; padding: 6px 12px 21px; cursor: default; }\n#songs li.bar:hover { background: none; }\n#songs .bar b { display: -webkit-box; overflow: hidden; font-size: 36px; font-weight: 800; font-stretch: 75%; line-height: 1.15; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#songs li.bar > div { overflow: visible; }\n.bar .do { display: flex; flex: none; gap: 6px; }\n.bar .do button { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.bar .do button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.bar .do .main { background: var(--light); color: var(--on-light); }\n.bar .do .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.bar .solid { fill: currentColor; }\n#songs .title { display: block; padding: 21px 12px 6px; color: var(--soft); font-size: 24px; cursor: default; }\n#songs li.title:hover { background: none; }\n#songs li.dragged { position: relative; z-index: 2; background: var(--lifted); box-shadow: 0 24px 66px rgb(0 0 0 / 0.5); cursor: grabbing; }\n.dragged .extras { visibility: hidden; }\n#songs li:hover { background: rgb(255 255 255 / 0.11); }\n#songs img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n#songs b { display: block; font-size: 27px; line-height: 1.25; }\n#songs span { color: var(--soft); font-size: 22.5px; font-variant-numeric: tabular-nums; }\n\n/* --- When there is nothing to play yet --- */\n#empty { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: 15px; padding-bottom: 90px; text-align: center; }\n#empty h1 { font-size: clamp(84px, 10vw, 210px); font-weight: 900; font-stretch: 62.5%; line-height: 1; }\n#empty p { color: var(--soft); font-size: 30px; }\n#selah:not(.empty) #empty { display: none; }\n.empty :is(#wall, #offers, #deck, #lyrics, #about, #upnext, #us) { visibility: hidden; }\n\n#toast { position: absolute; z-index: 8; top: 117px; left: 50%; display: flex; gap: 24px; align-items: center; min-height: 72px; padding: 0 33px; border-radius: 148.5px; background: var(--text); color: var(--on-light); font-weight: 600; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); animation: swap 0.35s; translate: 0 0; }\n#lost { position: absolute; z-index: 8; top: 111px; left: 50%; display: flex; align-items: center; gap: 27px; min-height: 78px; padding: 0 36px; border-radius: 148.5px; background: #ffb224; color: #2b1a00; font-weight: 700; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); white-space: nowrap; }\n#lost button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n#toast { max-width: calc(100vw - 72px); white-space: nowrap; }\n#toast span { overflow: hidden; text-overflow: ellipsis; }\n#toast button { flex: none; }\n/* In the other places the top belongs to the search field. */\n.away #toast { top: auto; bottom: 39px; }\n#toast button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n\n/* --- The small player: the same window, shrunk --- */\n#small { position: absolute; z-index: 9; inset: 0; display: none; align-content: space-between; padding: 18px 21px; background: linear-gradient(rgb(0 0 0 / 0.5), transparent 40%, rgb(0 0 0 / 0.8)); opacity: 0; transition: opacity 0.25s; -webkit-app-region: drag; }\n.mini:hover #small, .mini:not(.playing) #small { opacity: 1; }\n#small .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }\n#small .row > p { overflow: hidden; }\n#small b, #small small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#small b { font-size: 31.5px; font-weight: 900; font-stretch: 75%; line-height: 1.15; }\n#small small { color: var(--soft); font-size: 21px; }\n#small button { -webkit-app-region: no-drag; display: grid; flex: none; place-items: center; width: 66px; height: 66px; border-radius: 50%; }\n#small button:hover { background: rgb(255 255 255 / 0.2); }\n#small .play { background: var(--light); color: var(--on-light); }\n#small :is(.play, .next) svg { fill: currentColor; stroke: none; }\n.mini { --screen: 100vw; }\n.mini #small { display: grid; }\n.mini :is(#home, #dock, header, #deck, #lyrics, #about, #floor, #halo, #toast, #tip, #tour, #lost, #panel, #upnext, #us, #ask, #offers, #search, #library, .tv:not([data-pos='0'])) { display: none; }\n.mini #now { inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; }\n.mini #wall { top: 0; transform: none; transition: none; }\n.mini :is(.tv, #stage) { border-radius: 0; }\n\n/* --- Tips at the right moment, and the tour --- */\n#tip { position: absolute; z-index: 7; top: 117px; left: 50%; display: flex; align-items: center; gap: 21px; max-width: calc(100vw - 72px); min-height: 93px; padding: 12px 15px 12px 33px; border: 1.5px solid rgb(255 255 255 / 0.14); border-radius: 33px; background: color-mix(in oklch, var(--room) 86%, transparent); backdrop-filter: blur(27px); box-shadow: 0 27px 90px rgb(0 0 0 / 0.5); font-size: 25.5px; font-weight: 600; transform: translateX(-50%); animation: tip 0.6s cubic-bezier(0.2, 0.9, 0.3, 1.2); }\n[dir='rtl'] #tip { padding: 12px 15px; }\n.away #tip { top: auto; bottom: 39px; }\n#tip > i { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 21px; background: var(--light); color: var(--on-light); }\n#tip svg { width: 54px; height: 54px; stroke-width: 2.6; }\n#tip button { flex: none; min-height: 63px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#tip button:hover { background: rgb(255 255 255 / 0.22); }\n#tip button:not(.got) { background: var(--light); color: var(--on-light); font-weight: 700; }\n@keyframes tip { from { opacity: 0; transform: translate(-50%, -16px) scale(0.94); } }\n#tip :is(.roll, .tap, .caret, .grow, .sweep, .slide, .pop) { animation: 1.5s infinite ease-in-out; transform-box: fill-box; transform-origin: center; }\n#tip .roll { animation-name: roll; }\n@keyframes roll { from { transform: translateY(-3px); opacity: 0.2; } 40% { opacity: 1; } to { transform: translateY(7.5px); opacity: 0; } }\n#tip .tap { animation-name: tap; }\n#tip .tap.b { animation-delay: 0.75s; }\n@keyframes tap { 0%, 30%, to { fill: transparent; } 12% { fill: rgb(0 0 0 / 0.28); } }\n#tip .caret { animation: caret 1s infinite steps(2, jump-none); }\n@keyframes caret { from { opacity: 1; } to { opacity: 0; } }\n#tip .grow { animation-name: grow; }\n@keyframes grow { from { transform: scale(0.7); } 60%, to { transform: scale(1.25); } }\n#tip .sweep { stroke-dasharray: 20; animation-name: sweep; }\n@keyframes sweep { from { stroke-dashoffset: 20; } 70%, to { stroke-dashoffset: 0; } }\n#tip .slide { animation-name: slide; animation-direction: alternate; }\n@keyframes slide { to { transform: translateY(-11px); } }\n#tip .pop { animation-name: pop; }\n@keyframes pop { 0%, to { transform: scale(0.75); opacity: 0.6; } 45% { transform: scale(1.1); opacity: 1; } }\n\n#tour { position: absolute; z-index: 9; inset: 0; display: grid; place-items: center; background: color-mix(in oklch, var(--room) 70%, transparent); backdrop-filter: blur(39px); animation: swap 0.5s; }\n#tour .tour-card { display: grid; gap: 15px; width: min(840px, calc(100vw - 72px)); text-align: center; animation: tour 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes tour { from { opacity: 0; transform: translateY(30px); } }\n#tour h1 { margin-top: 39px; font-size: 66px; font-weight: 900; font-stretch: 75%; line-height: 1.05; }\n#tour .tour-card > p { color: var(--soft); font-size: 27px; text-wrap: balance; }\n#tour .t-steps { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; margin-top: 33px; }\n#tour .t-steps > :first-child { justify-self: start; }\n#tour .t-steps > :last-child { justify-self: end; }\n#tour .t-steps button { min-height: 75px; padding: 0 36px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; font-weight: 600; }\n#tour .t-steps button:hover { color: var(--text); }\n#tour .t-steps .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n#tour .t-steps .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.t-dots { display: flex; gap: 12px; }\n.t-dots i { width: 12px; height: 12px; border-radius: 148.5px; background: rgb(255 255 255 / 0.25); transition: width 0.3s; }\n.t-dots .on { width: 39px; background: var(--light); }\n/* The scenes: the thing itself happens in them, again and again */\n.scene { position: relative; height: 405px; overflow: hidden; border-radius: 45px; background: radial-gradient(ellipse at 50% 120%, color-mix(in oklch, var(--light) 42%, transparent), transparent 70%), rgb(255 255 255 / 0.06); }\n.typing { display: grid; align-content: center; justify-items: center; gap: 18px; }\n.typing .t-field { display: flex; align-items: center; justify-content: flex-start; gap: 7.5px; width: 450px; height: 81px; margin-bottom: 12px; padding: 0 30px; border-radius: 27px; background: rgb(255 255 255 / 0.16); }\n.typing .t-field b { height: 19.5px; border-radius: 13.5px; background: var(--text); animation: typed 4s infinite steps(7); }\n.typing .t-field u { width: 4.5px; height: 39px; border-radius: 3px; background: var(--light); animation: caret 0.9s infinite steps(2, jump-none); }\n@keyframes typed { from { width: 0; } 32%, 92% { width: 192px; } to { width: 0; } }\n.typing .t-line { width: 450px; height: 51px; border-radius: 18px; background: linear-gradient(to var(--from, left), rgb(255 255 255 / 0.3) 78px, rgb(255 255 255 / 0.1) 78px); opacity: 0; animation: lines 4s infinite; }\n.typing .t-line:nth-child(2) { background: linear-gradient(to left, var(--on-light) 78px, var(--light) 78px); }\n[dir='ltr'] .typing .t-line { transform: scaleX(-1); }\n.typing .t-line:nth-child(3) { animation-delay: 0.1s; }\n.typing .t-line:nth-child(4) { animation-delay: 0.2s; }\n@keyframes lines { 0%, 34% { opacity: 0; translate: 0 18px; } 44%, 90% { opacity: 1; translate: 0 0; } to { opacity: 0; } }\n.wheeling .t-screens { position: absolute; inset: 0; }\n.wheeling .t-screens i { position: absolute; top: 69px; left: calc(50% - 157.5px); width: 315px; height: 177px; border-radius: 24px; background: linear-gradient(135deg, oklch(0.8 0.15 calc(var(--hue) + var(--turn))), oklch(0.45 0.13 calc(var(--hue) + var(--turn) + 40))); animation: screens 6s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n.wheeling i:nth-child(1) { --turn: 0; }\n.wheeling i:nth-child(2) { --turn: 110; animation-delay: -4.5s !important; }\n.wheeling i:nth-child(3) { --turn: 200; animation-delay: -3s !important; }\n.wheeling i:nth-child(4) { --turn: 290; animation-delay: -1.5s !important; }\n@keyframes screens { 0%, 18% { transform: none; opacity: 1; z-index: 2; } 25%, 43% { transform: translateX(calc(285px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } 50%, 68% { transform: translateX(calc(480px * var(--side))) scale(0.4); opacity: 0; } 69% { transform: translateX(calc(-320px * var(--side))) scale(0.4); opacity: 0; } 75%, 93% { transform: translateX(calc(-190px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } to { transform: none; opacity: 1; z-index: 2; } }\n.t-mouse { position: absolute; bottom: 33px; left: calc(50% - 28.5px); width: 57px; height: 87px; border: 4.5px solid var(--text); border-radius: 30px; }\n.t-mouse b { position: absolute; top: 13.5px; left: calc(50% - 3.75px); width: 7.5px; height: 18px; border-radius: 4.5px; background: var(--light); animation: turned 1.5s infinite; }\n@keyframes turned { 0%, 55% { transform: none; opacity: 1; } 80% { transform: translateY(19.5px); opacity: 0; } 81% { transform: translateY(-5px); opacity: 0; } to { transform: none; opacity: 1; } }\n.seeking { display: grid; align-content: center; justify-items: center; gap: 60px; }\n.t-track { position: relative; width: 570px; height: 12px; border-radius: 13.5px; background: rgb(255 255 255 / 0.2); }\n.t-track b { position: absolute; inset-block: 0; inset-inline-start: 0; border-radius: 13.5px; background: var(--light); animation: moves 4s infinite cubic-bezier(0.3, 0, 0.2, 1); }\n.t-track b::after { content: ''; position: absolute; inset-inline-end: -11px; top: -7px; width: 33px; height: 33px; border-radius: 50%; background: var(--text); }\n@keyframes moves { 0%, 8% { width: 30%; } 16%, 24% { width: 44%; } 32%, 40% { width: 58%; } 48%, 60% { width: 72%; } 70%, 80% { width: 58%; } 90%, to { width: 30%; } }\n.t-caps { display: flex; gap: 21px; }\n.t-caps kbd { display: grid; place-items: center; width: 105px; height: 93px; border-radius: 24px; background: var(--raised); box-shadow: inset 0 -5px 0 rgb(0 0 0 / 0.3); font-size: 40.5px; font-weight: 800; animation: pressed 4s infinite; }\n.t-caps kbd:nth-child(2) { animation-name: pressedNext; }\n@keyframes pressedNext { 0%, 7%, 15%, 23%, 31%, 39%, 47%, to { background: var(--raised); color: var(--text); translate: 0 0; } 10%, 26%, 42% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n@keyframes pressed { 0%, 60%, 70%, 80%, 90%, to { background: var(--raised); color: var(--text); translate: 0 0; } 65%, 85% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n.t-room { position: absolute; inset: 51px 135px; border-radius: 27px; background: rgb(0 0 0 / 0.35); overflow: hidden; }\n.t-room b { position: absolute; z-index: 2; inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; border-radius: 18px; background: linear-gradient(135deg, var(--light), oklch(0.5 0.15 calc(var(--hue) + 40))); animation: shrink 4.5s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n@keyframes shrink { 0%, 25% { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } 40%, 85% { inset-block-start: 201px; inset-inline-start: 411px; width: 138px; height: 81px; } to { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } }\n.t-room i { position: absolute; inset-inline-start: 33px; width: 330px; height: 57px; border-radius: 16.5px; background: rgb(255 255 255 / 0.17); opacity: 0; animation: lines 4.5s infinite; }\n.t-room i:nth-child(2) { top: 39px; }\n.t-room i:nth-child(3) { top: 117px; animation-delay: 0.08s; }\n.t-room i:nth-child(4) { top: 195px; animation-delay: 0.16s; }\n.keys .again { width: 100%; justify-content: center; }\n.keys .again button { min-height: 57px; padding: 0 27px; border-radius: 148.5px; background: var(--raised); color: var(--text); font-weight: 600; }\n.keys .again button:hover { background: var(--lifted); }\n\n@media (max-width: 1290px) {\n  header { grid-template-columns: auto 1fr auto; }\n  nav { justify-content: center; gap: 0; }\n  nav button { padding: 0 18px; }\n  #return { max-width: none; padding: 9px; }\n  #return span { display: none; }\n  :root { --screen: min(calc(100vw - 60px), calc((100vh - 495px) * 16 / 9)); }\n  .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n  .aside #wall { transform: none; opacity: 0.18; }\n  :root { --panel: min(660px, calc(100vw - 60px)); }\n  #panel { inset-inline-start: 30px; }\n  .open:not(.big) #names { padding: 0; }\n  #lyrics { inset-inline-start: 36px; width: calc(100vw - 72px); }\n  #library { grid-template: auto minmax(0, 1fr) / 1fr; gap: 21px; }\n  #lists { grid-template: auto minmax(0, 1fr) / repeat(3, auto); justify-content: start; gap: 0 42px; max-height: 44vh; }\n  #lists > button { font-size: 51px; }\n  #lists > button small { display: none; }\n  #mine { grid-column: 1 / -1; width: calc(100vw - 2 * max(7vw, 36px)); margin-top: 9px; }\n  #songs { align-self: stretch; max-height: none; }\n  #results li, #results li[aria-selected='true'] { grid-template-columns: 165px 1fr auto; }\n  #results:not(.ideas) li > :last-child { display: none; }\n  #results.ideas { grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); }\n}\n/* The row under the song always has air in it: it looks at its own width, and not at that of the window. */\n#deck { container: deck / inline-size; }\n@container deck (max-width: 1140px) {\n  #names { column-gap: 24px; }\n  .feel { gap: 12px; }\n  .feel button { width: 72px; height: 72px; }\n  .feel svg { width: 37.5px; height: 37.5px; }\n  .tools { gap: 0; }\n  .transport { gap: 12px; }\n  .volume { gap: 6px; }\n  .volume button { width: 60px; height: 60px; }\n  .volume output { font-size: 22.5px; }\n}\n\n/* --- The listener's own playlists --- */\n.ways { display: flex; gap: 12px; }\n#mine li.part { padding: 18px 9px 6px; color: var(--soft); font-size: 21px; font-weight: 600; }\n#mine li.part:first-child { padding-top: 3px; }\ni.four { grid-template-columns: 1fr 1fr; }\ni.four img { height: 100%; aspect-ratio: 1; }\n#songs .title:has(.again) { display: flex; align-items: center; gap: 9px; min-height: 78px; margin-top: 15px; }\n.again { display: grid; place-items: center; width: 54px; height: 54px; border-radius: 50%; color: var(--soft); }\n.again:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.again svg { width: 28.5px; height: 28.5px; }\n#songs .fitting:not(:hover, :focus-within) { opacity: 0.72; }\n#songs .fitting .extras { opacity: 1; }\n#songs .fitting > span { opacity: 0; }\n#songs .fitting .extras button { background: rgb(255 255 255 / 0.12); color: var(--text); }\n#songs .fitting .extras button:hover { background: var(--light); color: var(--on-light); }\n#sheet { position: absolute; z-index: 8; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 0.5); animation: appear 0.2s; }\n#sheet[hidden] { display: none; }\n.paper { display: grid; gap: 21px; box-sizing: border-box; width: min(750px, calc(100vw - 60px)); max-height: calc(100vh - 90px); padding: 36px; border-radius: 39px; background: var(--raised); box-shadow: 0 60px 180px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.07); animation: tour 0.35s cubic-bezier(0.2, 0.9, 0.3, 1); }\n.paper h2 { font-size: 40.5px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n.paper h3 { margin: 3px 0 -6px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n.paper input { box-sizing: border-box; width: 100%; min-width: 0; height: 81px; padding: 0 27px; border: 0; border-radius: 24px; outline: 0; background: rgb(255 255 255 / 0.09); color: var(--text); font: inherit; font-size: 30px; font-weight: 600; text-align: var(--text-side); }\n.paper input:focus { background: rgb(255 255 255 / 0.13); box-shadow: inset 0 0 0 3px var(--light); }\n.paper input::placeholder { color: var(--soft); font-weight: 500; }\n[dir='rtl'] .paper input:placeholder-shown { direction: rtl; }\n.chips { display: flex; flex-wrap: wrap; gap: 10.5px; }\n.chips button { min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.09); font-size: 23.25px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.chips button:hover { background: rgb(255 255 255 / 0.18); }\n.chips button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n.paper .other { width: 264px; height: 60px; padding: 0 24px; border-radius: 148.5px; font-size: 23.25px; }\n.paper .ends { display: flex; justify-content: end; gap: 12px; margin-top: 9px; }\n.paper .ends button { display: flex; align-items: center; gap: 10.5px; min-height: 72px; padding: 0 33px; border-radius: 148.5px; font-size: 24.75px; font-weight: 600; transition: background 0.15s; }\n.paper .ends button:hover { background: rgb(255 255 255 / 0.12); }\n.paper .ends .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n.paper .ends .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); }\n.paper .ends .new { margin-inline-end: auto; padding-inline: 21px 30px; background: rgb(255 255 255 / 0.09); }\n.paper .ends svg { width: 28.5px; height: 28.5px; stroke-width: 2.3; }\n.paper .song { display: grid; grid-template-columns: 138px minmax(0, 1fr); gap: 21px; align-items: center; }\n.paper .song img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.paper .song div > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper .song b { font-size: 27px; line-height: 1.25; }\n.paper .song span, .paper small { color: var(--soft); }\n.paper ul { overflow-y: auto; scrollbar-width: none; max-height: 44vh; margin: 0 -8px; }\n.paper li button { display: grid; grid-template-columns: 75px minmax(0, 1fr) auto 45px; gap: 21px; align-items: center; width: 100%; padding: 9px 12px; border-radius: 22.5px; text-align: start; transition: background 0.15s; }\n.paper li button:hover { background: rgb(255 255 255 / 0.09); }\n.paper li b { overflow: hidden; font-size: 25.5px; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper li i { display: grid; place-items: center; overflow: hidden; aspect-ratio: 1; border-radius: 15px; background: rgb(255 255 255 / 0.09); color: var(--soft); }\n.paper li i img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.paper li .check { width: 42px; border-radius: 50%; color: transparent; }\n.paper li [aria-pressed='true'] .check { background: var(--light); color: var(--on-light); }\n.paper .check svg { width: 27px; height: 27px; stroke-width: 2.8; }\n.mini #sheet { display: none; }\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }\n\n/* \"60 Minutes\" stays in its order, also in the Hebrew room. */\n:is(#hero-artist, #artist, #dock small, .card span, #results span, #upnext b) { unicode-bidi: plaintext; text-align: var(--text-side); }\n\n/* A song for a friend */\n.gift { display: flex; align-items: center; gap: 24px; }\n.gift img { width: 225px; aspect-ratio: 16 / 9; border-radius: 18px; object-fit: cover; }\n.gift div { min-width: 0; }\n.gift :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; unicode-bidi: plaintext; }\n.gift b { font-size: 28.5px; }\n.gift span { color: var(--soft); }\n.ends button:has(svg) { display: flex; align-items: center; justify-content: center; gap: 13.5px; }\n.ends button svg { width: 33px; height: 33px; }\n#version { color: var(--soft); font-size: 20.25px; text-align: center; }\n\n/* On the air */\n.card .on-air { display: flex; align-items: center; gap: 9px; background: rgb(0 0 0 / 0.74); font-weight: 700; }\n#rows .on-air i, .on-air i { display: block; flex: none; width: 12px; height: 12px; aspect-ratio: auto; border-radius: 50%; background: #ff4b4b; }\n.card .on-air span { color: rgb(255 255 255 / 0.75); font-weight: 500; }\n.airing #seek { visibility: hidden; }\n.airing :is(#passed, #dock-time) { display: inline-flex; align-items: center; gap: 10.5px; color: #fff; font-weight: 700; }\n.airing :is(#passed, #dock-time)::before { content: ''; width: 13.5px; height: 13.5px; border-radius: 50%; background: #ff4b4b; }\n\n/* --- Friends, and hearing together (ui/friends.js) --- */\n[data-do='friends'] { position: relative; }\n[data-do='friends'][data-here]::after { content: ''; position: absolute; top: 9px; inset-inline-end: 10.5px; width: 12px; height: 12px; border: 3px solid var(--room); border-radius: 50%; box-sizing: content-box; background: var(--light); }\n#friends { gap: 12px !important; }\n#friends h3 { margin: 9px 0 0; }\n#friends .about { color: var(--soft); font-size: 24px; line-height: 1.5; }\n#friends .calm { min-height: 66px; }\n#friends .main { background: var(--light); color: var(--on-light); font-size: 24.75px; font-weight: 800; }\n#friends .more { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 12px; }\n#friends .row { cursor: default; }\n#friends label.row { cursor: pointer; }\n.friend { display: grid; grid-template-columns: 138px minmax(0, 1fr) auto; gap: 21px; align-items: center; min-height: 90px; }\n.what { position: relative; display: block; overflow: hidden; aspect-ratio: 16 / 9; border-radius: 16.5px; background: var(--raised); }\n.what img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.friend:not(.hears) .what img { opacity: 0.45; }\n.friend .whom { text-align: start; border-radius: 12px; }\n.friend .whom > b { display: flex; align-items: center; gap: 12px; font-size: 27px; line-height: 1.3; }\n.friend bdi { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n.friend .whom > span { display: block; overflow: hidden; color: var(--soft); font-size: 21.75px; line-height: 1.35; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.friend .whom:hover > b { text-decoration: underline; text-underline-offset: 6px; }\n.friend > small { padding-inline: 12px; color: var(--light); font-size: 21.75px; font-weight: 600; }\n.friend .ask { min-width: 108px; height: 60px; padding: 0 25.5px; border-radius: 148.5px; background: var(--lifted); font-weight: 600; transition: background 0.2s, color 0.2s; }\n.friend .ask:hover { background: var(--light); color: var(--on-light); }\n.friend .ask[aria-pressed='true'] { background: none; box-shadow: inset 0 0 0 2.25px var(--light); color: var(--text); }\n.friend.away { grid-template-columns: minmax(0, 1fr); min-height: 60px; }\n.friend.away .what { display: none; }\n.friend.away .whom { display: flex; justify-content: space-between; align-items: center; gap: 18px; }\n.friend.away .whom > b { min-width: 0; color: var(--soft); font-size: 24.75px; }\n.friend.away .whom > span { flex: none; font-size: 21px; }\n.on-what { flex: none; color: var(--soft); }\n.on-what svg { width: 27px; height: 27px; stroke-width: 1.9; }\n\n.code { font-size: 69px; font-weight: 800; letter-spacing: 0.06em; line-height: 1.2; text-align: center; font-variant-numeric: tabular-nums; }\n.paper input.code { height: 108px; font-size: 48px; text-align: center; text-transform: uppercase; }\n.paper input.code::placeholder { opacity: 0.35; }\n.paper > small { font-size: 21.75px; }\n\n#us { position: absolute; top: calc(var(--screen) * 0.5625 * 0.845 + 33px); inset-inline-start: 36px; display: grid; justify-items: end; gap: 3px; width: calc((100vw - var(--screen)) / 2 - 84px); transition: opacity 0.3s; }\n#us[hidden] { display: none; }\n#us small { color: var(--soft); font-size: 21px; }\n#us b { display: flex; align-items: center; gap: 12px; max-width: 100%; font-size: 25.5px; line-height: 1.25; }\n#us bdi { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#us button { min-height: 48px; color: var(--soft); font-size: 21.75px; text-decoration: underline; text-underline-offset: 6px; }\n#us button:hover { color: var(--text); }\n\n/* A question stays until it is answered. What is only told stands under it. */\n#ask { position: absolute; z-index: 8; top: 117px; left: 50%; display: flex; align-items: center; gap: 21px; width: max-content; min-height: 105px; max-width: calc(100vw - 72px); padding: 0 16.5px; padding-inline-end: 21px; border-radius: 36px; background: var(--text); color: var(--on-light); box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); animation: swap 0.35s; }\n#ask .what { flex: none; width: 129px; border-radius: 21px; background: color-mix(in oklch, var(--on-light) 12%, transparent); }\n#ask div { margin-inline-end: 21px; }\n#ask div:first-child { margin-inline-start: 21px; }\n#ask b { display: flex; align-items: center; gap: 13.5px; font-size: 27px; line-height: 1.3; white-space: nowrap; }\n#ask small { display: block; overflow: hidden; max-width: 510px; font-size: 21.75px; font-weight: 500; opacity: 0.72; text-overflow: ellipsis; white-space: nowrap; }\n#ask bdi { overflow: hidden; text-overflow: ellipsis; }\n#ask .on-what { color: inherit; opacity: 0.7; }\n#ask button { flex: none; height: 69px; padding: 0 30px; border-radius: 148.5px; font-weight: 600; }\n#ask button:hover { background: color-mix(in oklch, var(--on-light) 10%, transparent); }\n#ask .main { padding: 0 36px; background: var(--on-light); color: var(--text); font-weight: 700; }\n#ask .main:hover { background: color-mix(in oklch, var(--on-light) 82%, #fff); }\n#ask:not([hidden]) ~ #toast { top: 240px; }\n\n/* Only what a TV has not, or has in another way. The rest is ui/style.css as it is. */\n#container, #app-background, body > div:not(#selah) { visibility: hidden !important; }\n#selah { position: fixed; z-index: 2147483000; inset: 0; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', sans-serif; text-align: start; user-select: none; } /* YouTube writes on the whole page */\n.win:first-child, [data-do='mini'] { display: none !important; }\n[dir='rtl'] #return { inset-inline-start: 33px; }\n#tv-player { position: absolute; inset: 0; }\n#tv-player video { position: absolute !important; inset: calc(-1 * var(--bars, 0%) * var(--high, 1)) auto auto calc((1 - var(--wide, 1)) * 50%) !important; width: calc(var(--wide, 1) * 100%) !important; height: calc(var(--high, 1) * 100%) !important; margin: 0 !important; object-fit: contain !important; transform: none !important; }\nheader > nav { grid-column: 2; }\nheader > .win:last-of-type { grid-column: 3; }\n[dir='ltr'] header > .win:last-of-type { grid-column: 1; }\n/* Where the remote is, seen from the sofa */\n#app :focus-visible { outline: 4.5px solid var(--text); outline-offset: 6px; }\n#app #query:focus-visible { outline: none; }\n#field:focus-within { outline: 4.5px solid var(--text); outline-offset: 6px; }\n:is(#songs, .tracks, .strip, .wall) li:focus-visible { outline-offset: -3px; background: rgb(255 255 255 / 0.13); }\n#songs li:focus > span { opacity: 1; }\n#lists > button { border-radius: 21px; }\n.paper li button:focus-visible, .chips button:focus-visible { outline-offset: -3px; }\n/* The TV has an older engine, which knows only this way to hide a scroll bar. */\n#selah ::-webkit-scrollbar { display: none; }\n/* A place that is not seen costs nothing, also while the light of the room changes. */\n#home[data-off], #search[data-off], #library[data-off], #now[data-off] { opacity: 0; translate: 0 -200vh; } /* out of the way of the pointer */\n/* The pointer goes through the place of the song to what is under it, and only its parts feel it. */\n#now { pointer-events: none; }\n#now > * { pointer-events: auto; }\n.row:has(#closing) { display: none; } /* there is no clock to go to */\n\n/* --- Lighter work, the same look --- */\n/* The page of YouTube goes on behind the room, and doesn't draw itself. */\n#container { content-visibility: hidden; contain: strict; }\n:root { transition: none; }\n/* The lights are drawn soft (shineOnTv in ui/app.js), so nothing has to soften them on every picture. */\n#light, #floor { filter: none; mask: none; }\n#halo { background: none; box-shadow: 0 0 138px var(--light); filter: none; transition: opacity 0.8s; }\n.playing #stage.live ~ #halo, .playing #halo { opacity: 0.3 !important; }\n#stage, .tv { clip-path: none !important; }\n.tv:is([data-pos='1'], [data-pos='-1']) { filter: none; background: #000; }\n.tv:is([data-pos='1'], [data-pos='-1']) img { opacity: 0.5; }\n.tv { transition: transform 0.5s cubic-bezier(0.25, 0.9, 0.25, 1), opacity 0.4s; }\n#rows, #lyrics, #songs, #mine ul { mask: none !important; }\n#sheet, #tour, #toast { backdrop-filter: none; }\n.view, #now[data-off] { transform: none; transition: opacity 0.2s, visibility 0s; }\n/* It comes by one movement alone (showHero in ui/home.js). With two for the same thing the graphics chip\n   gives up, and the whole screen is drawn again for every picture. */\n#hero-picture img { transform: none; transition: none; }\n.ghost i { animation: none; } /* rows that wait are mostly out of sight */\n.swap { animation: none; }\n#results.ideas li:not(.title, #hint) { animation: none !important; }\n#page .wide { mask: none; opacity: 0.5; }\n/* --- Seen from the sofa: nothing at the very edge, and everything large enough to aim at --- */\nheader { height: 111px; padding: 18px 51px 0; }\nnav { gap: 12px; }\nnav button { min-height: 69px; padding: 0 28.5px; font-size: 28.5px; }\nnav [data-view='search'] svg { width: 37.5px; height: 37.5px; }\nheader :focus-visible { outline-offset: 3px !important; }\n.win { gap: 12px; margin-inline: 0; }\n.win button { width: 87px; height: 75px; border-radius: 148.5px; background: rgb(255 255 255 / 0.12); color: var(--text); }\n.win svg { width: 40.5px; height: 40.5px; }\n#return { top: 28.5px; }\n[dir='rtl'] #return { inset-inline-start: 51px; }\n.view { inset: 111px 0 0; }\n#home { inset: 0; }\n:root { --screen: min(66vw, calc((100vh - 528px) * 16 / 9)); }\n#songs { max-height: calc(100vh - 111px - 3vh); }\n#deck { bottom: 39px; }\n/* The volume and the place in the song can be chosen like a button. */\n.line { height: 45px; background-size: 100% 9px; }\n.line::-webkit-slider-thumb { width: 30px; height: 30px; transform: none; }\n.line:focus-visible { border-radius: 148.5px; outline-offset: 7.5px !important; }\n.volume { gap: 21px; width: min(495px, 100%); }\n.volume output { display: none; } /* the number shows large while it changes */\n.row:has(#breathe) { display: none; } /* the light of a TV doesn't follow the music */\n#panel { visibility: visible; translate: 0 -200vh; }\n.open #panel { translate: none; }\n/* The pointer is answered at once too. */\n:is(.card, .tile, #songs li, .tracks li, #results li, #selah button):active { scale: 0.97; }\n#speed { width: 100%; min-height: 78px; margin-top: 21px; border-radius: 21px; background: var(--raised); font-size: 24px; font-weight: 600; }\n.speeds li { display: grid; grid-template-columns: 1.2fr 1.05fr 1.5fr; gap: 15px; padding: 13.5px 12px; font-size: 22.5px; white-space: nowrap; }\n.speeds li:nth-child(odd) { border-radius: 15px; background: rgb(255 255 255 / 0.06); }\n/* LG asks not to make the video itself see-through. The cover of the song hides it until it moves. */\n#stage { opacity: 1; transition: none; }\n#stage:not(.live) { visibility: hidden; }\n/* The whole panel is seen at once, and nothing of it is cut. */\n#panel { top: 6px; gap: 15px; max-height: calc(100vh - 111px - 33px); padding: 21px 36px; scroll-padding: 36px; }\n#panel section { gap: 13.5px; }\n#help { display: none !important; }\n.row { min-height: 72px; }\n#speed { min-height: 72px; margin: 12px 0 6px; }\n.speeds .about { display: block; color: var(--soft); font-size: 18px; }\n/* The tabs are readable on every picture. */\n.at-home header::before { content: ''; position: absolute; z-index: -1; inset: 0 0 -30px; background: linear-gradient(rgb(0 0 0 / 0.62), transparent); }\n/* The colors that come from the song, for these places alone. For the whole room it would take a TV\n   a quarter of a second to change them. */\n:is(#wall, #upnext, #us, #ask, #lyrics, #about, #deck, #dock, #shade), header { --room: oklch(0.15 0.03 var(--hue)); --raised: oklch(0.27 0.045 var(--hue)); --lifted: oklch(0.36 0.06 var(--hue)); --light: oklch(0.85 0.14 var(--hue)); --on-light: oklch(0.2 0.05 var(--hue)); --text: oklch(0.975 0.01 var(--hue)); --soft: oklch(0.82 0.035 var(--hue)); }\n/* The rows of the home are moved and never scrolled (moveRows in ui/home.js): the ring is there at\n   once, and the row glides after it. */\n#rowbox { position: absolute; z-index: 1; inset: calc(var(--top) + 3px) 0 0; overflow: clip; }\n#rows { position: relative; inset: auto; overflow: visible; transition: transform 0.26s cubic-bezier(0.25, 1, 0.5, 1); will-change: transform; }\n/* Made while nobody presses, and then ready: a row that is only worked on when it comes into sight\n   would do so in the middle of a move. */\n#rows section { overflow: clip; }\n#rows section:not(.genres) { content-visibility: visible; contain: layout paint style; }\n#rows ul { overflow: visible; width: max-content; transition: transform 0.2s cubic-bezier(0.25, 1, 0.5, 1); }\n.card i::after { transition: none; }\n/* A color that changes slowly makes the TV draw the whole screen for every picture of it. So colors\n   change at once, and only what the graphics chip moves by itself still moves. */\n#selah :is(button, input, li, i, svg, .tile, .sign) { transition-property: opacity, transform; }\n#shade { transition: none; }\n#return, .away #return { transition: opacity 0.2s; }\n#halo { transition-duration: 0.3s; }\n/* A new version waits (offerNew in tv/remote.js) */\n#selah .win:has(#renew) { display: flex; gap: 15px; align-items: center; }\n#selah:has(#offer) #renew { visibility: hidden; }\n#selah #renew { display: flex; align-items: center; gap: 13.5px; width: auto; height: 63px; padding: 0 27px; background: #fff; color: #15161a; font-size: 24.75px; font-weight: 700; white-space: nowrap; }\n#renew span { font-weight: 500; opacity: 0.62; }\n/* Its own quiet colors, as the settings have, and not those of the song */\n.paper:has(#offer) { --raised: #24262c; --light: #fff; --on-light: #15161a; --text: #f5f6f8; --soft: #a6abb6; color: var(--text); padding: 45px; }\n.paper:has(#offer) h2 { font-size: 45px; }\n.paper:has(#offer) p { margin: 0; color: var(--soft); font-size: 27px; }\n#offer button { min-height: 90px; padding: 0 45px; font-size: 31.5px; }\n/* Moved by the graphics chip alone, also where the list is see-through: the older engine of the TV\n   would draw the whole list again for every step. The next rows are seen before one comes to them. */\n#results, #songs, #page, #panel, #mine ul, #sheet ul { will-change: scroll-position, transform; }\n#results, #songs, #page { scroll-padding-block: 144px; }\n/* A picked row stays as large as the others, or the whole list is laid out again for each press. */\n#results:not(.ideas) li, #results:not(.ideas) li[aria-selected='true'] { grid-template-columns: 210px 1fr auto auto; }\n#results li[aria-selected='true'] b { font-size: 33px; }\n/* What would be laid out again for every picture of a move is simply there. */\n#names { transition: none; }\n:is(#artist, #hero-artist):focus-visible { outline-offset: 0; }\n.enter > *, .enter .row { animation: none; }\n/* The home stays drawn while it is away, so coming back to it is only a move. */\n#home { will-change: translate, opacity; }\n/* All of the speed check fits into one photo. */\n.paper .speeds { max-height: none; }\n.speeds li { padding: 10.5px 12px; }\n/* Going from one place to another moves what is drawn already, and nothing is drawn again for it: the\n   places, the light and its shade are pictures of their own, which only appear and disappear. */\n#now, #light, #shade { will-change: translate, opacity; }\n#selah.at-home.pictured:not(.nothing) :is(#light, #shade) { visibility: visible; opacity: 0; }\n.away #shade { background-color: transparent; }\n#shade::after { content: ''; position: absolute; inset: 0; background: color-mix(in oklch, var(--room) 74%, transparent); opacity: 0; will-change: opacity; }\n.away #shade::after { opacity: 1; }\n/* The screen has the shape of the video, and what is black around it lies outside. Nothing is cut out of a\n   picture here: the screen itself is as large as the video. */\n#selah :is(#stage, .tv) { inset: var(--bars, 0%) var(--sides, 0%) var(--low, 0%); }\n#selah .tv img { position: absolute; top: calc(-1 * var(--bars, 0%) * var(--high, 1)); left: calc((1 - var(--wide, 1)) * 50%); width: calc(var(--wide, 1) * 100%); height: calc(var(--high, 1) * 100%); }\n.tv[data-pos='1'] { transform: translateX(calc(-89% * var(--side) * var(--wide, 1))) rotateY(calc(26deg * var(--side))) scale(0.66); }\n.tv[data-pos='-1'] { transform: translateX(calc(89% * var(--side) * var(--wide, 1))) rotateY(calc(-26deg * var(--side))) scale(0.66); }\n/* The light of the song is soft already (shineOnTv in ui/app.js). */\n#aura canvas { filter: none; opacity: 0.6; }\n/* The song under the lists. Its picture stands for the video, and nothing comes slowly. */\n#dock { animation: none; will-change: transform; contain: layout style; }\n#dock::before { top: -70px; }\n#dock .peek { background: #17181c center / cover; }\n#dock .turns button { width: 66px !important; height: 66px !important; }\n#way .lit i, #way .mark { will-change: transform; }\n#way .ghost { display: none; }\n/* The small buttons of a row are not made yet, and have their place (extras in ui/queue.js). */\n.extras.later { width: calc(var(--count) * 66px - 3px); }\n.tile .extras.later, #results.ideas .extras.later { width: 0; }\n#results li, #songs li, .tracks li { contain: layout style; } /* one row is laid out without the others */\n" }));
document.body.insertAdjacentHTML('beforeend', trust("<div id=\"selah\" class=\"empty\"><div id=\"veil\" aria-hidden=\"true\"></div>\n<div id=\"splash\" aria-hidden=\"true\"></div>\n<div id=\"splash-light\" aria-hidden=\"true\"></div>\n\n<div id=\"app\">\n  <canvas id=\"light\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n  <div id=\"shade\"></div>\n\n  <header>\n    <div class=\"win\">\n      <button type=\"button\" class=\"close\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 5l14 14M19 5L5 19\" /></svg></button>\n      <button type=\"button\" data-do=\"maximize\" aria-label=\"הגדלת החלון\" title=\"הגדלת החלון\"><svg viewBox=\"0 0 24 24\"><rect x=\"5\" y=\"5\" width=\"14\" height=\"14\" rx=\"2\" /></svg></button>\n      <button type=\"button\" data-do=\"minimize\" aria-label=\"מזעור\" title=\"מזעור\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 12h14\" /></svg></button>\n    </div>\n    <button type=\"button\" id=\"return\" data-do=\"return\" aria-label=\"חזרה למקום שממנו באת\" title=\"חזרה למקום שממנו באת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg><span dir=\"auto\"></span></button>\n    <nav aria-label=\"מקומות\">\n      <button type=\"button\" data-view=\"home\" data-shelf=\"music\" aria-current=\"page\">מוזיקה</button>\n      <button type=\"button\" data-view=\"home\" data-shelf=\"videos\">סרטונים</button>\n      <button type=\"button\" data-view=\"now\">מתנגן</button>\n      <button type=\"button\" data-view=\"library\">הספרייה</button>\n      <button type=\"button\" data-view=\"search\" aria-label=\"חיפוש\" title=\"חיפוש\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.500 4.500\" /></svg></button>\n    </nav>\n    <div class=\"win\">\n      <button type=\"button\" data-do=\"friends\" aria-expanded=\"false\" aria-label=\"חברים\" title=\"חברים\" hidden><svg viewBox=\"0 0 24 24\"><circle cx=\"9\" cy=\"8.500\" r=\"3.500\" /><path d=\"M2.800 19.500c.5-3.600 3-5.500 6.200-5.500s5.700 1.900 6.200 5.500M15.800 5.300a3.500 3.500 0 0 1 0 6.400M18 14.600c1.800.8 2.900 2.500 3.200 4.900\" /></svg></button>\n      <button type=\"button\" data-do=\"settings\" aria-expanded=\"false\" aria-label=\"הגדרות\" title=\"הגדרות\"><svg viewBox=\"0 0 24 24\"><path d=\"M12.5,2.7Q12.9,2.7 13.3,3.3Q13.6,3.8 13.9,4.4Q14.1,4.9 14.5,5.1Q14.8,5.3 15.1,5.4Q15.5,5.5 16.1,5.3Q16.6,5.1 17.3,4.9Q17.9,4.8 18.3,5.1Q18.6,5.4 18.9,5.7Q19.2,6.1 19.1,6.7Q18.9,7.4 18.7,7.9Q18.5,8.5 18.6,8.9Q18.7,9.2 18.9,9.5Q19.1,9.9 19.6,10.1Q20.2,10.4 20.7,10.7Q21.3,11.1 21.3,11.5Q21.4,12.0 21.3,12.5Q21.3,12.9 20.7,13.3Q20.2,13.6 19.6,13.9Q19.1,14.1 18.9,14.5Q18.7,14.8 18.6,15.1Q18.5,15.5 18.7,16.1Q18.9,16.6 19.1,17.3Q19.2,17.9 18.9,18.3Q18.6,18.6 18.3,18.9Q17.9,19.2 17.3,19.1Q16.6,18.9 16.1,18.7Q15.5,18.5 15.1,18.6Q14.8,18.7 14.5,18.9Q14.1,19.1 13.9,19.6Q13.6,20.2 13.3,20.7Q12.9,21.3 12.5,21.3Q12.0,21.4 11.5,21.3Q11.1,21.3 10.7,20.7Q10.4,20.2 10.1,19.6Q9.9,19.1 9.5,18.9Q9.2,18.7 8.9,18.6Q8.5,18.5 7.9,18.7Q7.4,18.9 6.7,19.1Q6.1,19.2 5.7,18.9Q5.4,18.6 5.1,18.3Q4.8,17.9 4.9,17.3Q5.1,16.6 5.3,16.1Q5.5,15.5 5.4,15.1Q5.3,14.8 5.1,14.5Q4.9,14.1 4.4,13.9Q3.8,13.6 3.3,13.3Q2.7,12.9 2.7,12.5Q2.6,12.0 2.7,11.5Q2.7,11.1 3.3,10.7Q3.8,10.4 4.4,10.1Q4.9,9.9 5.1,9.5Q5.3,9.2 5.4,8.9Q5.5,8.5 5.3,7.9Q5.1,7.4 4.9,6.7Q4.8,6.1 5.1,5.7Q5.4,5.4 5.7,5.1Q6.1,4.8 6.7,4.9Q7.4,5.1 7.9,5.3Q8.5,5.5 8.9,5.4Q9.2,5.3 9.5,5.1Q9.9,4.9 10.1,4.4Q10.4,3.8 10.7,3.3Q11.1,2.7 11.5,2.7Q12.0,2.6 12.5,2.7z\" /><circle cx=\"12\" cy=\"12\" r=\"2.900\" /></svg></button>\n      <button type=\"button\" data-do=\"mini\" aria-label=\"נגן קטן\" title=\"נגן קטן\"><svg viewBox=\"0 0 24 24\"><path d=\"M21 9.500V8a3.500 3.500 0 0 0-3.500-3.500h-11A3.500 3.500 0 0 0 3 8v8a3.500 3.500 0 0 0 3.500 3.500H9\" /><rect class=\"solid\" x=\"12\" y=\"12.500\" width=\"9.500\" height=\"7.500\" rx=\"2.300\" /></svg></button>\n    </div>\n  </header>\n\n  <section id=\"home\" class=\"view\">\n    <div id=\"hero\">\n      <div id=\"hero-picture\" aria-hidden=\"true\"></div>\n      <div id=\"hero-text\">\n        <small id=\"hero-label\"></small>\n        <h1 id=\"hero-title\" dir=\"auto\"></h1>\n        <button type=\"button\" id=\"hero-artist\" data-do=\"heroWhose\" title=\"לדף של מי שעשה את זה\"></button>\n        <div class=\"row\">\n          <button type=\"button\" id=\"hero-play\" data-do=\"playHero\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\" /></svg><span>נגן</span></button>\n          <div id=\"hero-extras\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"rowbox\"><div id=\"rows\"></div></div>\n    <div id=\"offline\"><p>אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב</p><button type=\"button\" data-do=\"againHome\">לנסות שוב</button></div>\n  </section>\n\n  <main id=\"now\" class=\"view\" data-off>\n    <div id=\"empty\">\n      <h1>מה שומעים?</h1>\n      <p>פשוט תתחיל להקליד שם של שיר או אמן</p>\n    </div>\n    <div id=\"wall\">\n      <div id=\"halo\"></div>\n      <canvas id=\"floor\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n      <div id=\"aura\" aria-hidden=\"true\"><canvas width=\"32\" height=\"18\"></canvas></div>\n      <div id=\"stage\"></div>\n      <div id=\"subs\" aria-live=\"off\"><div id=\"sub\" hidden><p></p><i></i><i></i><i></i><i></i></div></div>\n      <div id=\"offers\" role=\"group\" aria-label=\"מה אחרי השיר הזה\" inert></div>\n      <output id=\"flash\" aria-hidden=\"true\"></output>\n    </div>\n    <button type=\"button\" id=\"upnext\" title=\"לתור\" hidden><small>השיר הבא</small><b dir=\"auto\"></b></button>\n    <div id=\"us\" hidden></div>\n    <div id=\"lyrics\" aria-label=\"מילים\"><div id=\"lines\"></div></div>\n    <div id=\"about\"><span></span><button type=\"button\" data-do=\"wordsSooner\">להקדים</button><button type=\"button\" data-do=\"wordsLater\">לאחר</button><button type=\"button\" data-do=\"wordsAgain\">לבחור שורה מחדש</button></div>\n    <section id=\"deck\" aria-label=\"מתנגן\">\n      <div id=\"names\">\n        <h1 id=\"title\" dir=\"auto\"></h1>\n        <button type=\"button\" id=\"artist\" data-do=\"whose\" title=\"לדף של מי שעשה את זה\"></button>\n        <div class=\"feel\">\n          <button type=\"button\" data-do=\"like\" aria-label=\"אהבתי\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z\" /></svg></button>\n          <button type=\"button\" data-do=\"keep\" aria-label=\"הוספה לפלייליסט\"><svg viewBox=\"0 0 24 24\"><rect x=\"3.500\" y=\"7.500\" width=\"13\" height=\"13\" rx=\"3\" /><path d=\"M8 4h9.500A2.500 2.500 0 0 1 20 6.500V16M10 11v6M7 14h6\" /></svg></button>\n          <button type=\"button\" data-do=\"dislike\" aria-label=\"לא אהבתי\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M7 4v10.500M7 14.500l4 6c1.600 0 2.500-1 2.500-2.500V14.500h4.700a2 2 0 0 0 2-2.400l-1.300-6.500A2 2 0 0 0 17 4H7M3.500 4H7v10.500H3.500z\" /></svg></button>\n        </div>\n      </div>\n      <div class=\"time\"><span id=\"passed\">0:00</span><input id=\"seek\" class=\"line\" type=\"range\" min=\"0\" step=\"1\" value=\"0\" aria-label=\"מיקום בשיר\"><span id=\"total\">0:00</span></div>\n      <div class=\"controls\">\n        <div class=\"tools\">\n          <button type=\"button\" data-do=\"sing\" aria-label=\"מילים\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 6h16M8 11h12M4 16h9\" /><circle cx=\"17.5\" cy=\"17\" r=\"2.2\" /><path d=\"M19.7 17v-5\" /></svg></button>\n          <button type=\"button\" data-do=\"subs\" aria-label=\"כתוביות\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"3\" /><path d=\"M7 15h3.500M13.500 15H17M7 11.500h6M16 11.500h1\" /></svg></button>\n          <button type=\"button\" data-do=\"big\" aria-label=\"מסך גדול\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg></button>\n        </div>\n        <div class=\"transport\">\n          <button type=\"button\" data-do=\"back\" aria-label=\"הקודם\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 5.500v13l9-6.500zM16 5.500h2.400v13H16z\" /></svg></button>\n          <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n          <button type=\"button\" data-do=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n        </div>\n        <div class=\"volume\">\n          <button type=\"button\" data-do=\"sound\" aria-label=\"צליל\" aria-expanded=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 4v6M6 14v6M12 4v2M12 10v10M18 4v9M18 17v3M4 12h4M10 8h4M16 15h4\" /></svg></button>\n          <button type=\"button\" data-do=\"mute\" aria-label=\"השתקה\"><svg viewBox=\"0 0 24 24\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19z\" /><path class=\"if-heard\" d=\"M15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /><path class=\"if-silent\" d=\"M16 9.500l5 5M21 9.500l-5 5\" /></svg></button>\n          <input id=\"volume\" class=\"line\" type=\"range\" min=\"0\" max=\"100\" aria-label=\"עוצמה\">\n          <output id=\"percent\" for=\"volume\"></output>\n        </div>\n      </div>\n    </section>\n    <aside id=\"panel\" aria-labelledby=\"panel-title\">\n      <header><button type=\"button\" class=\"leave\" data-do=\"closePanel\" aria-label=\"חזרה\" title=\"חזרה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg></button><h2 id=\"panel-title\"></h2><button type=\"button\" id=\"help\" data-do=\"keys\" aria-expanded=\"false\" aria-controls=\"keys\" aria-label=\"מקשי קיצור\" title=\"מקשי קיצור\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"2.500\" y=\"6\" width=\"19\" height=\"12\" rx=\"2.500\" /><path d=\"M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8\" /></svg></button></header>\n      <section id=\"sound\">\n        <canvas id=\"wave\" aria-hidden=\"true\"></canvas>\n        <div class=\"presets\" id=\"presets\" role=\"group\" aria-label=\"סוג הצליל\"></div>\n        <div>\n          <h3>מנגן דרך</h3>\n          <button type=\"button\" class=\"device\" id=\"device\" aria-expanded=\"false\" aria-controls=\"devices\"><i></i><b dir=\"auto\"></b><span>החלפה</span></button>\n          <div id=\"devices\" hidden></div>\n        </div>\n      </section>\n      <section id=\"friends\"></section>\n      <section id=\"settings\">\n        <div id=\"trouble\" role=\"status\" hidden><p></p><button type=\"button\"></button></div>\n        <div class=\"rows\">\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg><span>איכות</span><div class=\"choices\" id=\"quality\" role=\"group\" aria-label=\"איכות הווידאו\"></div></div>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><span>דילוג אוטומטי</span><input type=\"checkbox\" role=\"switch\" id=\"skipping\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"8\" y=\"4\" width=\"13\" height=\"9\" rx=\"2\" /><path d=\"M5 8v6a2 2 0 0 0 2 2h9M2.500 12v5a2 2 0 0 0 2 2H12\" /></svg><span>הצעות בסוף השיר</span><input type=\"checkbox\" role=\"switch\" id=\"offering\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"4\" id=\"orb\" /><path d=\"M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M18.700 5.300l-1.400 1.400M6.700 17.300l-1.400 1.400\" /></svg><span>אור נושם</span><input type=\"checkbox\" role=\"switch\" id=\"breathe\"></label>\n        </div>\n        <div class=\"rows\">\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M3.500 12h17M12 3.500c5 5 5 12 0 17M12 3.500c-5 5-5 12 0 17\" /></svg><span>שפה</span><div class=\"choices\" id=\"language\" role=\"group\" aria-label=\"שפה\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"3\" /><path d=\"M9.500 9.500l5 5M14.500 9.500l-5 5\" /></svg><span>כפתור ה־X</span><div class=\"choices\" id=\"closing\" role=\"group\" aria-label=\"מה קורה כשסוגרים את החלון\"></div></div>\n          <div class=\"row\" id=\"account\" hidden><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"8.500\" r=\"4\" /><path d=\"M4.500 20c.8-4 3.700-6 7.500-6s6.700 2 7.500 6\" /></svg><span>חשבון Google<small id=\"account-name\" dir=\"auto\"></small></span><button type=\"button\" id=\"account-do\" class=\"calm\" data-do=\"account\"></button></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M12 7.500V12l3 2\" /></svg><span>מה ששמעת וראית</span><button type=\"button\" class=\"calm\" data-do=\"forget\">ניקוי</button></div>\n        </div>\n        <ul class=\"keys\" id=\"keys\" hidden><li><kbd>רווח</kbd>עצירה</li><li><kbd id=\"key-next\"></kbd>קדימה בשיר</li><li><kbd id=\"key-back\"></kbd>אחורה בשיר</li><li><kbd dir=\"ltr\">↑ ↓</kbd>עוצמה</li><li><kbd>Backspace</kbd>חזרה</li><li><kbd>גלגלת</kbd>שיר אחר</li><li><kbd dir=\"ltr\">Shift + ← →</kbd>שיר אחר</li><li><kbd>גלגלת על הכתוביות</kbd>הגודל שלהן</li><li><kbd id=\"key-type\"></kbd>חיפוש</li><li><kbd dir=\"ltr\">Shift + Enter</kbd>מהחיפוש לתור</li><li class=\"again\"><button type=\"button\" data-do=\"tips\">סיור קצר</button></li><li class=\"credits\" dir=\"ltr\">SponsorBlock · LRCLIB · uBlock Origin · Electron</li></ul>\n        <p id=\"version\" dir=\"ltr\"></p>\n      </section>\n    </aside>\n  </main>\n\n  <div id=\"dock\">\n    <button type=\"button\" class=\"song\" data-do=\"openSong\" aria-label=\"לשיר שמתנגן\"><i class=\"peek\"></i><span><b id=\"dock-title\" dir=\"auto\"></b><small id=\"dock-artist\"></small></span></button>\n    <div class=\"turns\">\n      <button type=\"button\" data-do=\"back\" aria-label=\"הקודם\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 5.500v13l9-6.500zM16 5.500h2.400v13H16z\" /></svg></button>\n      <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n      <button type=\"button\" data-do=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n    </div>\n    <div class=\"track\"><span id=\"dock-time\" dir=\"ltr\"></span><div id=\"way\" aria-hidden=\"true\"><div class=\"lit\"><i></i></div><div class=\"mark\"></div><div class=\"ghost\"></div></div><span id=\"dock-length\" dir=\"ltr\"></span></div>\n    <div class=\"ends\"></div>\n  </div>\n\n  <section id=\"search\" class=\"view\" data-off>\n    <label id=\"field\"><svg viewBox=\"0 0 24 24\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.5 4.5\" /></svg><input id=\"query\" type=\"text\" placeholder=\"מה שומעים?\" autocomplete=\"off\" spellcheck=\"false\" aria-label=\"חיפוש\" dir=\"auto\"></label>\n    <div id=\"kinds\" role=\"group\" aria-label=\"מה לחפש\"></div>\n    <button type=\"button\" id=\"who\" hidden></button>\n    <ul id=\"results\" role=\"listbox\" aria-label=\"תוצאות\"></ul>\n    <div id=\"page\" hidden></div>\n  </section>\n\n  <section id=\"library\" class=\"view\" data-off>\n    <div id=\"lists\"></div>\n    <ul id=\"songs\"></ul>\n  </section>\n\n  <div id=\"tip\" role=\"status\" hidden></div>\n  <div id=\"sheet\" role=\"dialog\" aria-label=\"פלייליסט\" hidden></div>\n  <div id=\"tour\" role=\"dialog\" aria-label=\"סיור קצר\" hidden></div>\n  <div id=\"ask\" role=\"alertdialog\" aria-label=\"בקשה מחבר\" hidden></div>\n  <div id=\"toast\" role=\"status\" hidden></div>\n  <div id=\"lost\" role=\"status\" hidden><span>כרטיס הקול התנתק. ממשיכים כשהוא חוזר</span><button type=\"button\" data-do=\"otherDevice\">לבחור אחר</button></div>\n\n  <div id=\"small\">\n    <div class=\"row\">\n      <button type=\"button\" data-do=\"mini\" aria-label=\"חזרה למסך המלא\" title=\"חזרה למסך המלא\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\" /></svg></button>\n      <button type=\"button\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 6l12 12M18 6L6 18\" /></svg></button>\n    </div>\n    <div class=\"row\">\n      <p><b id=\"small-title\" dir=\"auto\"></b><small id=\"small-artist\"></small></p>\n      <div class=\"row\">\n        <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n        <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n      </div>\n    </div>\n  </div>\n</div>\n\n</div>"));
// The place of the video in the room. On the computer it is a page of its own; here the real
// video of YouTube's TV page is moved into it, and the messages stay in the same page.

function makePlayer() {
  const player = h('div', { id: 'tv-player' });
  player.send = (_, message) => document.dispatchEvent(new CustomEvent('hadar-do', { detail: JSON.stringify(message) }));
  document.addEventListener('hadar-say', ({ detail }) => player.dispatchEvent(Object.assign(new Event('ipc-message'), { args: [detail] })));
  // The player may make itself a new video element. Moved within one page, it plays on.
  const take = () => {
    const video = document.querySelector('.html5-video-player video');
    if (video && video.parentElement !== player && player.isConnected) player.replaceChildren(video);
  };
  setInterval(take, 250);
  return player;
}

// The opening: the light of the button goes on, the name comes, and one flies through the
// button into the room, which is already working behind it. A click or a key goes in at once.

// A TV has a small part of the strength of a computer. What moves there is only moved, and never
// drawn again: see the places that ask for this, and tv/tv.css.
const IS_TV = true; // tools/tv/build.js makes it true

const INTRO = ["data:image/webp;base64,UklGRkocAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCCECwAAMAcBnQEqOAQ4BD5JJJFGoqIhoSAIAFAJCWlu4XdDTtBcswB//9n+f9itLzpQP/9v7/WAT2Ae+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvrN+fojrJtsBVk22AqybbAVZNToA1kgWS7Xi5OQ99snIe+2TkPfbJyHvtk5D32yc4iLlatW5teLk5D32ych77ZOF8iIHk5D32ych77ZOQ99srVq3NrxcnIe+2TkPfbHQUIuTkPfbJyHvwBAPfbJyG/vIW28XJyHvtk5D32ycibS7Xi5OQ+BASKBteLzL9PbJ2lbm14uTkPfbJyHvtoRLk5D32rJCe8paVAsl2vFyciiRaVAsl2vFych77ZOuJOQ99snXFqXtdEF2lQLJdrxdIJfS7Xi5OQ99snIe/YLOIi5QMvnW517D+GdRAwD32ych77kfnk5D32ych77ZOQ99snIe+2TtK3Msy5E4BtDCu0qBZPQ25teLk5D32ych77ib7ZOQ99xN9ssuiyPh8vfbMZae2kEvpdrxcnIe+2TkPfntPbJyHvz2ntk77HzK7pbqMcILxI4RFUuTkPfbJyHvtk5D4YrT2ych8MVp7ZOQCEi8O2HRCYEO82vFych77ZOQ99spnQIB77ZOuJOQ99sr0IgnpdrxdCJcnIe+2TkPfbJyHwxWntk5D4gMqBZLteR2ntk5IarIe+2TkPfbJyHvtlM3k5D32ymbych77VkRHCC7SpAh77ZOQ99snIe+2Tk6LAPfbKBtilpUCtJYLLUogWelLk5D32ych77ZOQ+GK09uZfp89p7ZMSKDPJyHvt0rSC7SoFku14uTkPfYNN4t9LteLk64k4/kUXUWlQLLUpIgHvtk5D32ych77ZOuJOQ99sn+5jO68SJXCC7SoFku2wMUQLJdrxcnIe+2TkPfbJyHvuJvSnlECyXa8XJyKJFpUCyXa8XJyHvtk67BAPfbJxnxeqLU/T2ych77ZOcRJoEXJyHvtk5D32ych+zfp7ZOQ3qxgnpnk5D32ych78EV5tza8XJyHvtk5D357T2ych77ZOQ99snIe+2TkP2b9PbJyHvtk5D32ydcSch77ZOQ99snIe+2TkPfauwLyQ99snIe+2TkPfbHNSFy+l2vFyckABtza8XJyHvtXTtPbJyHvtk5D32ych1HtFhM2vFych77ZjLT2ych9FU0uuych77ZOQ99snIe+2qKmSlsOiC7YdEF2lQLJdlomwXaVAsl2vFych77ZORAWFQlGTFKzYomT4IuLyjS1jxDrpnr9Dd56ip+89RQr32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ycKAA/v/kv4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABDr/HP+Vc9Pu84VyxMtbtwoc285IkfI+0/ZAP3872wPuVhBLMzD2wS1BFKmvBKKtORr2gKb1QBTeedfqn+Jq0hbgnN30X+pllsKEOWXN0/8DwtMADYWJC4eP6rlgKDZ1vtxVc1yeJY0gANiXhXmbARWpnouhTm5vIyaIacutzAiXAbOWbw+VEol+x2ZL1LYnwzeHLZqnCtU0QIEObtIn63BPEVrhRKrC5RYs0NOE9gaPauW4yihoAaU3g5DHgOqcn2Dy2aMYVDftLzbNgk/zQpurM04HrpqGSRHAObzDTN3/xQ2WzXZG0rvdBAB1LYQFwlezmrIT/s6821kxHd3tkYODSssnBKXt3PqneBvPcCKdznkcVZFcXkhIGR6XVNWfcSUCzYeozaJRs+gERwzd5LD2L3bW9wOksfPjPgniWUgDFe2bBAaOkjiMcqz5TM1aZ3owA9ya/7fdm7b/bcHfu/0pTdgiUtTUArQLO74KOekt/Jdd4oeJ6FUTwHVYa9ErkCIyYoOT/J1ZFOv3OyjRbo0tQ6dVd+FAtsyd7A6T6CytC1WjHY+oIquarakI2tlyqrSGIEM7hZcaaqqJRjJxAL3qz05YLA1sAgfZRMuBuUTqKYKUchOOJVnfJb+V0XF2AHPslhJVyF1SsOCC9RQy3w7xl2c1oCCWtWAIBAFkF3fVJmfYn8IkmU34NS2iLiDGYSlN8VJsIKd+2Sa2XQqUHFc2xUOrvD7ECJnVjPGqKhPHY0KZYGqgcEF/3+cQt2So+C7iAyZ0y8mCM5GGb55usVYJy7wYae0BcBwdx2AQMA/EoUJmCDjxLpFqrWQMKiuKtdlowv1BvsQ0HAU8tu09aB4wErRzDwR3bgvts7gw/GHJYyrixhdn7CcPhxjcMsX3M73T4lgA+Cn4FT+o9sMyDpAi84ndtAt99dFA++uxJUwIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","data:image/webp;base64,UklGRv5YAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCA4SAAA8L0BnQEqOAQ4BD5JJI9GIqIhKSEw6EEgCQlpbvolrnt5vt//bps1d/K5jLVP43/a51eOj/E2QMrzvRf3W7ldOoAg4oXSn+lfmnzHeKHQA8xLMdow/9v0sP0TnwNLab+oNn/W79lLI6FmEPTx/afNL6a/mK/bL9jPek9F3+x9QD/Yel//4fZf/rnqAfrd61P5Y/DB/cf+76VHqAf//1AOpf7Wf1T8iveT9P/of9/4d/tn7jzOb8/0/Q89lfZr/E+Id7T/zP5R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"];
const INTRO_WORD = "data:image/webp;base64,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jGHojzXFQSYh/VfWT7teoD/Ff67/wOvf+8HsIfqaPERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERBCDvvUAgLDpGRq67u7u7u7u7utG62qPi9kVliYlu6vdvAaIryIiIiIiIiIN+bZsJEY8FdVVVVVVVVVVI31UZQZdTxfe++Kx+ie2BcjOo5DYiSlu64Mt6REREREREQxVUxRUCieZJGCYlxjq+8W5hijt8NVIxyG+/DIErlQnh1ZfwnVVTP9i9Mi7XkiTuVSWVPZMkS0PszHQniw7YaWCTDC3y4bK+NCTwE4VQEJK233kd2lEr1WtD68hCqn2E7pYOPOdFcjATgDUF+qkM4tPClbgRk86+ZUfPnQTt/pooqk49CDiZZBohmXfdoAsiDfp1VUYs3zMW+ayspv7RH0RsiO9v/gczIwYCrkOLo7Uml3Kz64KVDOVa21errJOxQvUCWJ4/zVF3Qy5a3Uy6xPlEYRg2YYBNWSi4RkS8PyOln++YJxwvn6MmcapoWOfQUmBYY2MFBoyryvzxjZAb0sSQrKN2E8yJYe6Cjw4i8hRdnfzGdC2r+BI5uv9j1KzXTcNoini75rFgsBVZ++PlGLwlLqSyqSCUNB0VxdXzr6/HBnxXpL2bgk3euj/ePm2pX8BfSAsvH680spi9ZiKEVbCoQZbyJ0s2AuWm2b7q+R8eVFq5NhrQi/FmG3HSpEBomVzqljplWV2HEA6x7xZN5+nYSDKU7qbJwnFS/d8a0ehDGngjsa1GYAy0eiIliE7BwAG3Y2QWCbA2OZAtYrpoCTsmQxX4RfV/YtlH5SKKgn9VOZQYqoPhOmhZFmYz8joyZcEzfVB1cSShqabLO78Qmv6K83BD2mOURAZcktbU6YrkcHyNXr1F375tOB8UMEGBXWpPI+EFa8SpesIvYlSswCxiXKu7VRCknLrQ6e2Q17/+T2h6D+9Og6fsE/ZLILL8n7WlNlKiGcDBb7x8erbW1SIRmIL1nxidt6eRm+btXPSGvspAMPijbnbJEH7Lhf9ztWyaallt1eASOTuhta+x09vbJMSIiIiIiIiIiIiIiIXm4bVmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZfVfp92Bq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";

// The page of YouTube is put into the window once the first light is on. One flies in when it is
// there, and the lights have gone around.
let stillNow;
const introIsStill = new Promise((done) => (stillNow = done));
let playerCameAt = 0; // when its page was ready

// Where the button stands in the pictures, as a part of their size
const CORNERS = [[0.419, 0.377], [0.419, 0.612], [0.63, 0.495]];
const [midX, midY] = [0, 1].map((axis) => CORNERS.reduce((sum, corner) => sum + corner[axis], 0) / 3);
const NIGHT = '#0b0c10';

// The same opening on a TV. While the page of YouTube comes up, the TV stops again and again, up to a
// second each time. So nothing here is drawn while it moves: every part is a picture that is ready, and
// the graphics chip alone turns, enlarges and fades them. It goes on also while the TV itself stands still.
async function openOnTv([word, dark, lit], splash, end) {
  const size = Math.min(innerHeight * 0.96, 1300);
  const [left, top] = [innerWidth / 2 - size / 2, innerHeight * 0.44 - size / 2];
  const [cx, cy] = [left + midX * size, top + midY * size];
  const place = (element, x, y, wide, high = wide) => Object.assign(element.style, { position: 'absolute', left: `${x}px`, top: `${y}px`, width: `${wide}px`, height: high ? `${high}px` : 'auto', maxWidth: 'none', transform: 'none' });
  const plug = document.createElement('div');
  plug.style.cssText = `position: absolute; inset: 0; background: ${NIGHT};`;
  splash.style.background = 'none';
  const glow = document.createElement('div');
  const reach = size * 1.4;
  place(glow, left + size * 0.502 - reach / 2, top + size * 0.4995 - reach / 2, reach);
  const [wheel, veil] = [colorWheel(), lightVeil(size, reach)];
  place(wheel, reach * 0.01, reach * 0.01, reach * 0.98);
  place(veil, -2, -2, reach + 4);
  glow.append(wheel, veil);
  const door = doorOf(CORNERS.map(([x, y]) => [left + x * size, top + y * size]));
  place(door, 0, 0, innerWidth, innerHeight);
  for (const image of [dark, lit]) {
    place(image, left, top, size);
    image.style.opacity = 1;
  }
  place(word, innerWidth / 2 - size * 0.18, top + size * 0.79, size * 0.36, 0);
  for (const element of [door, lit]) element.style.transformOrigin = element === door ? `${cx}px ${cy}px` : `${midX * 100}% ${midY * 100}%`;
  splash.append(plug, glow, dark, word, door, lit);
  const startedAt = performance.now();
  const move = (element, frames, time, more) => element.animate(frames, { duration: time, fill: 'both', ...more });
  const soft = 'cubic-bezier(0.4, 0, 0.5, 1)';
  move(wheel, [{ transform: 'rotate(0)' }, { transform: 'rotate(1turn)' }], 1600, { iterations: Infinity });
  move(glow, [{ opacity: 0, transform: 'scale(0.72, 0.86)' }, { opacity: 1, transform: 'none' }], 900, { delay: 180, easing: soft });
  move(lit, [{ opacity: 0 }, { opacity: 1 }], 1000, { easing: soft });
  move(word, [{ opacity: 0, transform: 'translateY(18px)' }, { opacity: 1, transform: 'none' }], 500, { delay: 350, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' });
  door.style.opacity = 0;
  setTimeout(stillNow, 100);
  const isAsked = new Promise((done) => ['keydown', 'pointerdown'].forEach((type) => addEventListener(type, done, { once: true })));
  await Promise.race([calmMoment(3600), isAsked]);
  await Promise.race([new Promise((done) => setTimeout(done, 1700 - (performance.now() - startedAt))), isAsked]);
  // One flies in through the button, and the room is seen in it from the first moment.
  const nearer = Array.from({ length: 14 }, (_, i) => ({ transform: `scale(${(1 + (i / 13) ** 2.6 * 30).toFixed(3)})` }));
  dark.style.opacity = 0;
  move(word, [{ opacity: 1 }, { opacity: 0 }], 220);
  move(door, [{ opacity: 0 }, { opacity: 1 }], 110);
  move(glow, [{ opacity: 1 }, { opacity: 0 }], 200);
  move(plug, [{ opacity: 1 }, { opacity: 0 }], 260, { delay: 90 });
  move(lit, [{ opacity: 1 }, { opacity: 0 }], 420, { delay: 80, easing: soft });
  move(lit, nearer, 780);
  await move(door, nearer, 780).finished.catch(() => {});
  end();
}
// The home is there, and for a moment every picture came in time
function calmMoment(longest) {
  return new Promise((done) => {
    const startedAt = performance.now();
    let last = startedAt;
    let calmSince = startedAt;
    (function look() {
      const now = performance.now();
      if (now - last > 90 || !document.querySelector('#rows .card, .nothing')) calmSince = now;
      last = now;
      if (now - calmSince > 260 || now - startedAt > longest) return done();
      requestAnimationFrame(look);
    })();
  });
}
// The lights that go around the button, as one wheel of colors
function colorWheel() {
  const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  const paint = canvas.getContext('2d');
  const colors = paint.createConicGradient((160 * Math.PI) / 180, 128, 128);
  for (const [at, color] of [[0, '#ff7a2e'], [0.13, '#f7a98a'], [0.32, '#7a5f9c'], [0.4, '#2c3f8f'], [0.5, '#2f7dff'], [0.64, '#b9b4f6'], [0.82, '#83588a'], [0.92, '#a8442a'], [1, '#ff7a2e']]) colors.addColorStop(at, color);
  paint.fillStyle = colors;
  paint.arc(128, 128, 128, 0, 2 * Math.PI);
  paint.fill();
  return canvas;
}
// What lies over the wheel: the night, with a soft opening in the shape of the light. So the light keeps
// its place and its soft edge while its colors turn under it. A noise that is not seen hides the steps.
function lightVeil(size, reach) {
  const SMALL = 360;
  const part = (length) => (length * size * SMALL) / reach;
  const shape = Object.assign(document.createElement('canvas'), { width: SMALL, height: SMALL }).getContext('2d');
  const open = (wide, high, round, blur, strength) => {
    shape.filter = `blur(${blur}px)`;
    shape.fillStyle = `rgb(0 0 0 / ${strength})`;
    shape.beginPath();
    shape.roundRect((SMALL - part(wide)) / 2, (SMALL - part(high)) / 2, part(wide), part(high), round);
    shape.fill();
  };
  open(0.74, 0.5625, part(0.28), part(0.12), 0.5);
  open(0.56, 0.375, part(0.06), part(0.04), 1);
  const large = Math.min(1024, Math.round(reach));
  const canvas = Object.assign(document.createElement('canvas'), { width: large, height: large });
  const paint = canvas.getContext('2d');
  paint.fillStyle = NIGHT;
  paint.fillRect(0, 0, large, large);
  paint.globalCompositeOperation = 'destination-out';
  paint.imageSmoothingQuality = 'high';
  paint.drawImage(shape.canvas, 0, 0, large, large);
  paint.globalCompositeOperation = 'source-atop';
  paint.globalAlpha = 0.5;
  paint.fillStyle = paint.createPattern(noise(), 'repeat');
  paint.fillRect(0, 0, large, large);
  return canvas;
}
// The night with the shape of the button cut out of it
function doorOf(corners) {
  const canvas = Object.assign(document.createElement('canvas'), { width: innerWidth / 2, height: innerHeight / 2 });
  const paint = canvas.getContext('2d');
  paint.fillStyle = NIGHT;
  paint.fillRect(0, 0, canvas.width, canvas.height);
  paint.globalCompositeOperation = 'destination-out';
  paint.beginPath();
  for (const [x, y] of corners) paint.lineTo(x / 2, y / 2);
  paint.fill();
  return canvas;
}

// A dark light in 256 steps would show rings. A noise that is not seen itself hides them.
function noise() {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 256;
  const paint = tile.getContext('2d');
  const dots = paint.createImageData(256, 256);
  for (let i = 0; i < dots.data.length; i += 4) {
    dots.data[i] = dots.data[i + 1] = dots.data[i + 2] = Math.random() < 0.5 ? 0 : 255;
    dots.data[i + 3] = Math.random() * 7;
  }
  paint.putImageData(dots, 0, 0);
  return tile;
}
function grain() {
  const place = Object.assign(document.createElement('canvas'), { className: 'grain', width: innerWidth, height: innerHeight });
  const wide = place.getContext('2d');
  wide.fillStyle = wide.createPattern(noise(), 'repeat');
  wide.fillRect(0, 0, innerWidth, innerHeight);
  return place;
}

(async () => {
  const splash = document.getElementById('splash');
  const light = document.getElementById('splash-light');
  const end = () => {
    stillNow();
    // What turns without an end goes on after its place is gone, and wakes the TV for every picture of the screen.
    for (const one of splash.getAnimations({ subtree: true })) one.cancel();
    splash.remove();
    light.remove();
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return end();
  const load = async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  };
  // On a TV the pictures are a part of the app, and nothing is waited for.
  const now = (src) => Object.assign(new Image(), { decoding: 'sync', src });
  if (IS_TV) return openOnTv([now(INTRO_WORD), ...INTRO.map(now)], splash, end);
  const late = new Promise((done) => setTimeout(done, 1500));
  const all = await Promise.race([Promise.all([load(INTRO_WORD), ...INTRO.map(load)]).catch(() => null), late]);
  if (!all) return end(); // the room doesn't wait for a picture
  const [word, ...frames] = all;

  const size = Math.min(innerHeight * 0.96, innerWidth * 1.1, 1300);
  const [left, top] = [innerWidth / 2 - size / 2, innerHeight * 0.44 - size / 2];
  // The light stands behind the button, a little inside its edges.
  const glow = Object.assign(document.createElement('div'), { className: 'glow' });
  for (const className of ['far', 'near']) {
    const place = Object.assign(document.createElement('i'), { className });
    place.append(document.createElement('b')); // the one that turns
    glow.append(place);
  }
  glow.style.setProperty('--size', `${size}px`);
  Object.assign(glow.style, { left: `${left + size * 0.222}px`, top: `${top + size * 0.312}px`, width: `${size * 0.56}px`, height: `${size * 0.375}px` });
  splash.append(glow, grain());
  const pictures = [splash, light].map((place) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = frames[0].naturalWidth;
    Object.assign(canvas.style, { left: `${left}px`, top: `${top}px`, width: `${size}px`, height: `${size}px`, transformOrigin: `${midX * 100}% ${midY * 100}%` });
    place.append(canvas);
    return canvas;
  });
  word.style.width = `${Math.min(size * 0.36, innerWidth * 0.6)}px`;
  word.style.top = `${top + size * 0.79}px`;
  splash.append(word);
  const paints = pictures.map((canvas) => canvas.getContext('2d'));

  const part = (time, from, length) => Math.max(0, Math.min(1, (time - from) / length));
  const soft = (x) => x * x * (3 - 2 * x);
  const STILL = 250;
  let fly = Infinity;
  const startedAt = performance.now();
  const hurry = () => {
    stillNow();
    fly = Math.min(fly, performance.now() - startedAt);
  };
  addEventListener('pointerdown', hurry, { once: true });
  addEventListener('keydown', hurry, { once: true });

  let shown = -1;
  (function draw() {
    const now = performance.now();
    const time = now - startedAt;
    if (time > STILL) stillNow();
    if (fly === Infinity && time > 1700 && (now - playerCameAt > 150 || time > 2600)) fly = time + 40;
    const at = soft(part(time, 0, 1000)) * (frames.length - 1);
    if (at !== shown) {
      shown = at;
      const first = Math.floor(at);
      for (const paint of paints) {
        paint.globalAlpha = 1;
        paint.clearRect(0, 0, paint.canvas.width, paint.canvas.height);
        paint.drawImage(frames[first], 0, 0);
        paint.globalAlpha = at - first;
        if (at > first) paint.drawImage(frames[first + 1], 0, 0);
      }
    }
    // It opens from the middle to the sides.
    const lit = soft(part(time, 180, 900));
    const flying = part(time, fly, 780);
    glow.style.opacity = lit * (1 - part(flying, 0, 0.55));
    glow.style.transform = `scale(${(0.72 + 0.28 * lit) * (1 + flying ** 2 * 3)}, ${(0.86 + 0.14 * lit) * (1 + flying ** 2 * 3)})`;
    const comes = 1 - (1 - part(time, 350, 500)) ** 3;
    word.style.opacity = comes * (1 - part(time, fly, 260));
    word.style.transform = `translate(-50%, ${(1 - comes) * 18}px)`;
    word.style.filter = comes < 1 ? `blur(${(1 - comes) * 8}px)` : '';

    const flown = part(time, fly, 780);
    if (flown > 0) {
      const scale = 1 + flown ** 2.6 * 30;
      for (const canvas of pictures) canvas.style.transform = `scale(${scale})`;
      const [cx, cy] = [left + midX * size, top + midY * size];
      const corners = CORNERS.map(([x, y]) => `${(cx + (x - midX) * size * scale).toFixed(1)} ${(cy + (y - midY) * size * scale).toFixed(1)}`);
      const button = `M${corners.join('L')}Z`;
      splash.style.clipPath = `path(evenodd, "M0 0H${innerWidth}V${innerHeight}H0Z ${button}")`; // the room is seen through it
      light.style.clipPath = `path("${button}")`;
      light.style.opacity = 1 - soft(part(time, fly + 80, 420));
    }
    if (flown < 1) requestAnimationFrame(draw);
    else end();
  })();
})();

;
// Gives times to words that came without them. The automatic captions know when each word
// is sung but often hear it wrong, so both texts are laid side by side, word against word.

const giveTimes = (() => {
  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const wordsOf = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}|['’׳"״]/gu, '')
      .toLowerCase()
      .replace(/[ךםןףץ]/g, (letter) => FINALS[letter])
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);

  // From 0 to 1: how much two words sound the same.
  const known = new Map();
  function likeness(a, b) {
    if (a === b) return 1;
    const key = `${a} ${b}`;
    if (known.has(key)) return known.get(key);
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const next = [i];
      for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] !== b[j - 1]));
      row = next;
    }
    const result = 1 - row[b.length] / Math.max(a.length, b.length);
    known.set(key, result);
    return result;
  }

  // The best way to lay the words on what was heard, in order. Returns pairs of places.
  function lay(words, heard) {
    const wide = heard.length + 1;
    const scores = new Float32Array((words.length + 1) * wide);
    const steps = new Uint8Array(scores.length); // 1: together, 2: a word nobody heard, 3: heard but not written
    for (let i = 1; i <= words.length; i++) {
      for (let j = 1; j < wide; j++) {
        const at = i * wide + j;
        const like = likeness(words[i - 1], heard[j - 1].word);
        const together = like >= 0.5 ? scores[at - wide - 1] + like * Math.min(4, words[i - 1].length) : -1;
        const best = Math.max(together, scores[at - wide], scores[at - 1]);
        scores[at] = best;
        steps[at] = best === together ? 1 : best === scores[at - wide] ? 2 : 3;
      }
    }
    const pairs = [];
    for (let i = words.length, j = heard.length; i && j; ) {
      const step = steps[i * wide + j];
      if (step === 1) pairs.unshift([--i, --j]);
      else if (step === 2) i--;
      else j--;
    }
    return pairs;
  }

  const WORD = 0.3; // seconds, about
  const TITLE = /^[^\p{L}]*(?:פזמון|בית|גשר|מעבר|פתיחה|סיום|(?:pre|post)?[- ]?chorus|verse|bridge|intro|outro|hook)(?:[^\p{L}].*)?$/iu; // says what comes, isn't sung

  // The lines that were surely heard, in order: [{ line, time, end }]
  function anchors(rows, sung) {
    const sizes = rows.map((row) => row.length);
    const all = rows.flatMap((row, line) => row.map((word, place) => ({ word, line, place })));
    const found = rows.map(() => []); // when each line begins, according to each of its words
    for (const [i, j] of lay(all.map(({ word }) => word), sung)) {
      const { line, place } = all[i];
      found[line].push({ start: sung[j].time - place * WORD, end: sung[j].time });
    }
    // Most of the words of a line have to agree. One word alone can be an accident.
    const sure = found.flatMap((words, line) => {
      const middle = words.map(({ start }) => start).sort((a, b) => a - b)[words.length >> 1];
      const agree = words.filter(({ start }) => Math.abs(start - middle) < 2.5);
      if (!agree.length || agree.length < Math.min(2, sizes[line]) || agree.length < sizes[line] * 0.3) return [];
      return [{ line, time: agree[0].start, end: agree.at(-1).end, weight: agree.length, sum: agree.length, before: null }];
    });
    // Each after the one before it: the heaviest chain that keeps the order.
    let last = null;
    sure.forEach((one, i) => {
      for (const before of sure.slice(0, i)) {
        if (before.time < one.time - 0.2 && before.sum + one.weight > one.sum) [one.sum, one.before] = [before.sum + one.weight, before];
      }
      if (one.sum > (last?.sum ?? 0)) last = one;
    });
    const chain = [];
    for (; last; last = last.before) chain.unshift(last);
    return chain;
  }

  // Lines between those that were heard get their place by their number of words.
  function fill(rows, chain) {
    const times = rows.map(() => null);
    for (const { line, time } of chain) times[line] = time;
    const ends = [{ line: -1, time: null }, ...chain, { line: rows.length, time: null }];
    const sizeOf = (a, b) => rows.slice(a, b).reduce((sum, row) => sum + Math.max(1, row.length), 0);
    const pace = WORD * 1.4;
    for (let k = 1; k < ends.length; k++) {
      const [from, to] = [ends[k - 1], ends[k]];
      for (let line = from.line + 1; line < to.line; line++) {
        if (from.time === null) times[line] = to.time - sizeOf(line, to.line) * pace;
        else {
          const even = to.time === null ? pace : (to.time - from.time) / sizeOf(from.line, to.line);
          const step = to.line - from.line > 4 ? even : Math.min(pace * 1.6, even); // a few lines, and then music
          times[line] = from.time + sizeOf(from.line, line) * step;
        }
      }
    }
    return times;
  }

  // A chorus is often written once and sung three times. Where much was heard and nothing
  // is written, lines from elsewhere in the song are looked for.
  function repeats(rows, sung, chain, length) {
    const added = [];
    const ends = [{ line: -1, end: 0 }, ...chain, { line: rows.length, time: length }];
    for (let k = 1; k < ends.length; k++) {
      const [from, to] = [ends[k - 1], ends[k]];
      if (to.time - from.end < 7 || to.line - from.line > 4) continue;
      const between = sung.filter(({ time }) => time > from.end + 0.5 && time < to.time - 0.5);
      if (between.length < 8) continue;
      // Lines that follow each other, not pieces from here and there.
      const runs = [];
      for (const one of anchors(rows, between)) {
        const step = one.line - (runs.at(-1)?.at(-1).line ?? -9);
        if (step > 0 && step < 4) runs.at(-1).push(one);
        else runs.push([one]);
      }
      for (const run of runs) {
        if (run.reduce((sum, { weight }) => sum + weight, 0) < 4) continue;
        const first = run[0].line;
        const times = fill(rows.slice(first, run.at(-1).line + 1), run.map((one) => ({ ...one, line: one.line - first })));
        times.forEach((time, i) => added.push({ line: first + i, time, end: run.find(({ line }) => line === first + i)?.end ?? time + 1 }));
      }
    }
    return added;
  }

  // texts: the lines of the song. heard: [{ time, words }], in seconds. Returns the
  // lines with their times, and which part of them was really heard (0 to 1).
  return (texts, heard, length) => {
    known.clear();
    const isLine = (text) => wordsOf(text ?? '').length > 0 && !TITLE.test(text);
    const lines = texts.filter(isLine);
    const starts = texts.flatMap((text, i) => (isLine(text) ? [i > 0 && !isLine(texts[i - 1])] : [])); // of a new part
    const rows = lines.map(wordsOf);
    const sung = heard.flatMap(({ time, words }) => wordsOf(words).map((word, place) => ({ word, time: time + place * WORD })));
    const chain = anchors(rows, sung);
    if (chain.length < 5) return { lines: [], share: 0 };
    const times = fill(rows, chain);
    let again = repeats(rows, sung, chain, length);
    if (again.length) again = [...again, ...repeats(rows, sung, [...chain, ...again].sort((a, b) => a.time - b.time), length)];
    const heardLines = new Set(chain.map(({ line }) => line));
    const timed = [
      ...lines.map((words, line) => ({ words, time: times[line], isNew: starts[line], isSure: heardLines.has(line) })),
      ...again.map(({ line, time }) => ({ words: lines[line], time, isNew: starts[line], isSure: true })),
    ]
      .sort((a, b) => a.time - b.time)
      .filter(({ time, isSure }) => isSure || time < length - 2) // what is left over was never sung
      .map(({ words, time, isNew }) => ({ words, isNew, time: Math.max(0, Math.round(time * 100) / 100) }));
    return { lines: timed, share: chain.length / rows.length };
  };
})();

;
// Makes subtitles: short sentences, in which every word has its own time.
// { start, end, words: [{ time, text }], isWhole }: a whole one has no times inside.

const Subtitles = (() => {
  const LETTERS = 74; // in one subtitle, two lines
  const SECONDS = 6;
  const PAUSE = 0.85; // between the starts of two words: the sentence is over
  const NOISE = /\[[^\]]*\]|\([^)]*(?:music|applause|laugh|מוזיקה|מחיאות|צחוק)[^)]*\)|[♪♫]/gi;
  const clean = (text) => text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').replace(/&gt;/g, '>').replace(NOISE, ' ');

  // --- What a machine heard: [{ time, words, isNew }], isNew where somebody else speaks ---

  function heardWords(events) {
    const words = [];
    let isNew = false;
    for (const { tStartMs = 0, segs = [] } of events ?? []) {
      for (const { utf8 = '', tOffsetMs = 0 } of segs) {
        const text = clean(utf8);
        if (text.includes('>>')) isNew = true;
        const parts = text.replace(/>>/g, ' ').split(/\s+/).filter(Boolean);
        parts.forEach((part, i) => {
          words.push({ time: (tStartMs + tOffsetMs) / 1000 + i * 0.22, text: part, isNew });
          isNew = false;
        });
      }
    }
    return words;
  }

  const length = (words) => words.reduce((sum, { text }) => sum + text.length + 1, -1);
  const spoken = ({ text }) => 0.16 + text.length * 0.055; // how long a word takes, about
  const ENDS = /[.!?…]["”״']?$/;

  // The sentences break where the speaker breathes.
  function fromHeard(words) {
    const parts = [];
    let part = [];
    const close = () => part.length && parts.push(part) && (part = []);
    for (const word of words) {
      const last = part.at(-1);
      if (last && (word.isNew || word.time - last.time > PAUSE + spoken(last) / 2 || (ENDS.test(last.text) && length(part) > 18))) close();
      part.push(word);
      while (length(part) > LETTERS || part.at(-1).time - part[0].time > SECONDS) {
        // The longest breath in the second half, and not right before the end
        let at = part.length - 1;
        let best = -1;
        for (let i = Math.max(1, Math.floor(part.length * 0.4)); i < part.length; i++) {
          const breath = part[i].time - part[i - 1].time - spoken(part[i - 1]) + (/[,;:]$/.test(part[i - 1].text) ? 0.3 : 0) - (part.length - i < 2 ? 0.25 : 0);
          if (breath > best) [at, best] = [i, breath];
        }
        parts.push(part.slice(0, at));
        part = part.slice(at);
      }
    }
    close();
    return withEnds(parts.map((list) => ({ start: list[0].time, words: list.map(({ time, text }) => ({ time, text })) })));
  }
  // Each one stays until the next, but not long after the last word.
  function withEnds(cues) {
    return cues.map((cue, i) => {
      const last = cue.words.at(-1);
      const said = Math.max(cue.end ?? 0, last.time + spoken(last) + 0.7, cue.start + 1.1);
      const next = cues[i + 1]?.start ?? Infinity;
      return { ...cue, end: Math.min(next - said < 0.35 ? next : said, next) }; // no blinking between two
    });
  }

  // --- What people wrote: the words are theirs, and the times come from what was heard ---

  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const sign = (text) => text.normalize('NFD').replace(/\p{M}|['’׳"״]/gu, '').toLowerCase().replace(/[ךםןףץ]/g, (one) => FINALS[one]).replace(/[^\p{L}\p{N}]+/gu, '');
  const isAlike = (a, b) => a === b || (Math.min(a.length, b.length) > 3 && (a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a)));

  // The longest row of the same words in both, in order.
  function match(words, heard) {
    const wide = heard.length + 1;
    const score = new Uint16Array((words.length + 1) * wide);
    for (let i = words.length - 1; i >= 0; i--) {
      for (let j = heard.length - 1; j >= 0; j--) {
        score[i * wide + j] = words[i] && isAlike(words[i], heard[j].sign) ? score[(i + 1) * wide + j + 1] + 1 : Math.max(score[(i + 1) * wide + j], score[i * wide + j + 1]);
      }
    }
    const pairs = new Map();
    for (let i = 0, j = 0; i < words.length && j < heard.length; ) {
      if (words[i] && isAlike(words[i], heard[j].sign) && score[i * wide + j] === score[(i + 1) * wide + j + 1] + 1) pairs.set(i++, heard[j++].time);
      else if (score[(i + 1) * wide + j] >= score[i * wide + j + 1]) i++;
      else j++;
    }
    return pairs;
  }

  // lines: [{ time, end, words }]. reach: how far from the written time a word may be heard.
  function fromWritten(lines, heard = [], reach = 1.6) {
    const signs = heard.map(({ time, text }) => ({ time, sign: sign(text) })).filter((word) => word.sign);
    const seen = new Set();
    const rows = lines
      .map(({ time, end, words }) => ({ time, end, texts: clean(words).replace(/^\s*(?:>>|[-–])\s*/, '').split(/\s+/).filter(Boolean) }))
      .filter(({ time, texts }) => texts.length && !seen.has(`${time} ${texts}`) && seen.add(`${time} ${texts}`));
    const cues = [];
    rows.forEach(({ time, end, texts }, row) => {
      const till = Math.min(end || Infinity, rows[row + 1]?.time ?? Infinity, time + 9);
      const around = signs.filter((word) => word.time > time - reach && word.time < till + reach);
      const pairs = match(texts.map(sign), around);
      const times = texts.map((_, i) => pairs.get(i));
      const isSure = pairs.size >= Math.max(1, texts.length * 0.45);
      if (!pairs.size && signs.length && /^\(.*\)$/.test(texts.join(' '))) return; // (a door closes)
      if (!isSure) return cues.push({ start: time, end: till, isWhole: true, words: texts.map((text) => ({ time, text })) });
      fill(times, texts, till);
      cues.push({ start: times[0], end: till < times.at(-1) + 0.3 ? undefined : till, words: texts.map((text, i) => ({ time: times[i], text })) });
    });
    // In order, also where two of them were pulled to each other
    for (let i = 1; i < cues.length; i++) if (cues[i].start <= cues[i - 1].start) cues[i].start = cues[i - 1].start + 0.3;
    return withEnds(cues.flatMap(divide));
  }
  // Words that were not heard get their times from the ones around them.
  function fill(times, texts, till) {
    const first = times.findIndex((time) => time !== undefined);
    for (let i = first - 1; i >= 0; i--) times[i] = times[i + 1] - spoken({ text: texts[i] });
    for (let i = first + 1; i < times.length; i++) {
      if (times[i] !== undefined) continue;
      let next = i;
      while (next < times.length && times[next] === undefined) next++;
      const from = times[i - 1];
      const to = times[next] ?? Math.max(from + 0.2, Math.min(till, from + texts.slice(i - 1).reduce((sum, text) => sum + spoken({ text }), 0)));
      const all = length(texts.slice(i - 1, next).map((text) => ({ text }))) + 1;
      let done = 0;
      for (let k = i; k < next; k++) {
        done += texts[k - 1].length + 1;
        times[k] = from + ((to - from) * done) / all;
      }
      i = next;
    }
    for (let i = 1; i < times.length; i++) times[i] = Math.max(times[i], times[i - 1]);
  }
  // A long one becomes two.
  function divide(cue) {
    if (length(cue.words) <= LETTERS * 1.25 || cue.words.length < 4) return [cue];
    const half = Math.ceil(cue.words.length / 2);
    const from = cue.isWhole ? cue.start + (cue.end - cue.start) / 2 : cue.words[half].time;
    const second = cue.isWhole ? cue.words.slice(half).map(({ text }) => ({ time: from, text })) : cue.words.slice(half);
    return [...divide({ ...cue, end: from, words: cue.words.slice(0, half) }), ...divide({ ...cue, start: from, words: second })];
  }

  // Captions come a little early or late. lines: the same words with better times.
  function closer(written, lines) {
    const first = (words) => sign(clean(words).split(/\s+/).find((word) => sign(word)) ?? '');
    const known = lines.map(({ time, words }) => ({ time, first: first(words) }));
    return written.map((cue) => {
      const word = first(cue.words);
      const near = known.filter((line) => line.first === word && Math.abs(line.time - cue.time) < 0.8);
      const best = near.sort((a, b) => Math.abs(a.time - cue.time) - Math.abs(b.time - cue.time))[0];
      return best ? { ...cue, time: best.time } : cue;
    });
  }

  return { heardWords, fromHeard, fromWritten, closer };
})();

;
// Hebrew is written in the page and in the code. This is the same in English.
// {0} is replaced by a value.

const ENGLISH = {
  // Window and places
  'סגירה': 'Close',
  'הגדלת החלון': 'Maximize',
  'מזעור': 'Minimize',
  'מקומות': 'Places',
  'מתנגן': 'Playing',
  'חיפוש': 'Search',
  'הספרייה': 'Library',
  'הגדרות': 'Settings',
  'מה ששמעת וראית': 'What you played',
  'ניקוי': 'Clear',
  'נגן קטן': 'Small player',
  'חזרה למסך המלא': 'Back to the full window',
  'חזרה למקום שממנו באת': 'Back to where you were',
  // Home
  'מוזיקה': 'Music',
  'סרטונים': 'Videos',
  'להמשיך לצפות': 'Continue watching',
  'כולם צופים עכשיו': 'Everyone is watching',
  'כי צפית ב״{0}״': 'Because you watched “{0}”',
  'חדש מהערוצים שלך': 'New from your channels',
  'לפי נושא': 'By topic',
  'קצת מהכול': 'A bit of everything',
  'חי עכשיו': 'Live now',
  'לפתוח כחלון צף': 'Open as a floating window',
  'להחזיר לפס למטה': 'Back to the bar below',
  'את החלון הקטן אפשר לגרור לכל מקום': 'The small window can be dragged anywhere',
  'חי': 'LIVE',
  'סטנדאפ': 'Stand-up',
  'פודקאסטים': 'Podcasts',
  'סדרות ותוכניות': 'Shows',
  'כדורגל': 'Football',
  'דוקו': 'Documentaries',
  'אוכל': 'Food',
  'טיולים': 'Travel',
  'טכנולוגיה': 'Tech',
  'גיימינג': 'Gaming',
  'רכב': 'Cars',
  'ידע ומדע': 'Science',
  'הסרטון הבא': 'Next video',
  'צפית לאחרונה': 'Watched lately',
  'אין מילים לסרטון': 'No lyrics for a video',
  'נציע פחות סרטונים של {0}': 'Fewer videos from {0} from now on',
  'להמשיך מאיפה שעצרת': 'Continue',
  'בשבילך': 'For you',
  'חם בישראל עכשיו': 'Hot in Israel now',
  'חדש מהאמנים שלך': 'New from your artists',
  'כי שמעת את {0}': 'Because you played {0}',
  'אהבת, ומזמן לא שמעת': 'Liked, and not played for a while',
  'לפי ז׳אנר': 'By genre',
  'מזרחית': 'Mizrahi',
  'ראפ ישראלי': 'Israeli rap',
  'פופ': 'Pop',
  'ישראלי רגוע': 'Israeli, calm',
  'רוק': 'Rock',
  'היפ הופ': 'Hip hop',
  'דאנס': 'Dance',
  'R&B וסול': 'R&B and soul',
  'לטיני': 'Latin',
  'קיי־פופ': 'K-pop',
  'אימון': 'Workout',
  'ישראלי של פעם': 'Israeli throwbacks',
  'לנגן את כל השורה': 'Play the whole row',
  'עוד שירים': 'More songs',
  'חזרה בשורה': 'Back in the row',
  'להמשיך': 'Continue',
  'נשארו {0} דק׳': '{0} min left',
  'ממשיכים מ־{0}': 'Going on from {0}',
  'מההתחלה': 'From the start',
  'לשיר שמתנגן': 'To the song that plays',
  'לעצור ולסגור': 'Stop and close',
  // Playing
  'מה שומעים?': 'What’s playing?',
  'פשוט תתחיל להקליד שם של שיר או אמן': 'Just start typing a song or an artist',
  'השיר הבא': 'Up next',
  'השיר הבא · {0} בתור': 'Up next · {0} queued',
  'לתור': 'To the queue',
  'מה אחרי השיר הזה': 'What to play after this song',
  'לנגן עכשיו': 'Play now',
  'לנגן אחרי השיר הזה': 'Play after this song',
  'להוסיף לתור': 'Add to the queue',
  'להוריד מהתור': 'Remove from the queue',
  'השיר הזה מתנגן עכשיו': 'This song is playing now',
  'הבא בתור: {0}': 'Up next: {0}',
  'נוסף לתור: {0}': 'Added to the queue: {0}',
  'ירד מהתור: {0}': 'Removed from the queue: {0}',
  'בחרת': 'Your picks',
  'ואחר כך, מההמלצות': 'Then, recommended',
  'הצעות בסוף השיר': 'Ideas at the end of a song',
  'מהחיפוש לתור': 'From search to the queue',
  'נגן': 'Play',
  'מיקום בשיר': 'Position in the song',
  'אהבתי': 'Like',
  'לא אהבתי': 'Dislike',
  'לא נציע יותר את {0}': 'Won’t offer {0} again',
  'נציע פחות שירים של {0}': 'Will offer less of {0}',
  '{0} חזר להמלצות': '{0} may be offered again',
  'להחזיר להמלצות': 'May be offered again',
  '״לא אהבתי״ מדלג, ולא מביא את השיר הזה שוב': '“Dislike” skips, and never brings this song again',
  'מילים': 'Lyrics',
  'צליל': 'Sound',
  'כתוביות': 'Subtitles',
  'לבחור שורה מחדש': 'Choose the line again',
  'אין כתוביות לסרטון הזה': 'This video has no subtitles',
  'פתח את המילים ולחץ על השורה ששרים עכשיו': 'Open the words and click the line that is sung now',
  'לחץ על השורה ששרים עכשיו, והמילים יסתנכרנו': 'Click the line that is sung now, and the words follow',
  'מסך גדול': 'Big screen',
  'הקודם': 'Previous',
  'נגן או עצור': 'Play or pause',
  'הבא': 'Next',
  'השתקה': 'Mute',
  'עוצמה': 'Volume',
  'השיר הזה לא זמין, עוברים לבא': 'This song isn’t available, playing the next one',
  'השיר הזה לא נטען, עוברים לבא': 'This song didn’t load, playing the next one',
  'אין אינטרנט. השיר ימשיך כשהחיבור יחזור': 'No internet. The song will go on when it’s back',
  'דילגנו על {0}': 'Skipped: {0}',
  'חזרה': 'Go back',
  'חסות': 'sponsor',
  'קידום עצמי': 'self-promotion',
  'בקשת לייק': 'like reminder',
  'פתיח': 'intro',
  'סיום': 'outro',
  'קטע בלי מוזיקה': 'a part without music',
  // Lyrics
  'מחפש את המילים…': 'Looking for the lyrics…',
  'מילים אוטומטיות של YouTube, ייתכנו טעויות': 'Automatic lyrics by YouTube, may contain mistakes',
  'המילים בלי תזמון. אפשר לגלול': 'These lyrics have no timing. You can scroll',
  'המילים לא בזמן?': 'Out of sync?',
  'לאחר': 'Later',
  'להקדים': 'Earlier',
  'לא מצאתי מילים לשיר הזה': 'No lyrics found for this song',
  'המילים מאוחרות ב־{0} שניות': 'Lyrics {0} seconds later',
  'המילים מוקדמות ב־{0} שניות': 'Lyrics {0} seconds earlier',
  'המילים בתזמון המקורי': 'Lyrics back to their own timing',
  // Search and library
  'תוצאות': 'Results',
  'כתוב שם של שיר, אמן או כמה מילים מהשיר': 'Type a song, an artist or a few words from the song',
  'לפי מה שאתה שומע': 'Based on what you play',
  'להתחלה': 'To start with',
  'שמעת לאחרונה': 'Played lately',
  'לא מצאתי כלום על ״{0}״': 'Nothing found for “{0}”',
  'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב': 'Can’t reach YouTube. Check your internet and try again',
  'השירים שאהבתי': 'Liked',
  'שמעתי': 'Played',
  'בהמשך': 'Up next',
  'לחיצה על הלב ליד שיר שומרת אותו כאן': 'Press the heart next to a song to keep it here',
  'כאן יופיעו השירים ששמעת': 'Songs you play will appear here',
  'כאן יופיעו השירים הבאים': 'The next songs will appear here',
  'שיר אחד': '1 song',
  '{0} שירים': '{0} songs',
  // On the TV
  // Tips and the tour
  'הבנתי': 'Got it',
  'לחפש? פשוט תתחיל להקליד, מכל מקום': 'Looking for a song? Just start typing, anywhere',
  'גלגלת בעכבר מחליפה שיר': 'The mouse wheel changes the song',
  'יש מילים מסונכרנות לשיר הזה': 'This song has lyrics that follow it',
  'להציג': 'Show',
  'החצים במקלדת זזים 5 שניות בשיר': 'The arrow keys move 5 seconds in the song',
  'אפשר לגרור את הכתוביות. גלגלת עליהן משנה את הגודל': 'Subtitles can be dragged. The wheel over them changes their size',
  'לחיצה כפולה על הסרטון פותחת מסך גדול': 'Double-click the video for the big screen',
  'Shift + Enter מוסיף לתור, בלי לעצור את השיר': 'Shift + Enter adds to the queue, and the song goes on',
  'העתקת קישור לפלייליסט מ־YouTube? לחץ כאן Ctrl + V': 'Copied a link to a YouTube playlist? Press Ctrl + V here',
  'הנגן הקטן נשאר מעל כל החלונות': 'The small player stays above every window',
  'לנסות': 'Try it',
  'סיור קצר': 'Short tour',
  'דילוג': 'Skip',
  'יאללה, מוזיקה': 'Let’s play',
  'מקלידים, והשיר מתנגן': 'Type, and it plays',
  'מכל מקום באפליקציה, בלי ללחוץ על כלום קודם. Enter מנגן': 'From anywhere in the app, without a click before. Enter plays',
  'גלגלת מחליפה שיר': 'The wheel changes the song',
  'למטה לשיר הבא, למעלה לקודם': 'Down for the next one, up for the one before',
  'החצים זזים בתוך השיר': 'The arrows move in the song',
  '5 שניות בכל לחיצה. למעלה ולמטה זו העוצמה, ורווח עוצר': '5 seconds each time. Up and down are the volume, and Space pauses',
  'חוזרים, והסרטון נשאר איתך': 'Go back, and the video stays with you',
  'החץ למעלה מחזיר אותך לאותו מקום, והשיר ממשיך בפינה': 'The arrow at the top returns you to the same place, and the song goes on in the corner',
  // Playlists
  'הפלייליסטים שלי': 'My playlists',
  'ייבוא מ־YouTube': 'Import from YouTube',
  'להדביק קישור לפלייליסט': 'Paste a link to a playlist',
  'זה לא נראה כמו קישור לפלייליסט': 'This doesn’t look like a link to a playlist',
  'פלייליסט': 'Playlist',
  'לייקים מ־YouTube': 'Liked on YouTube',
  'מביא את הפלייליסט…': 'Getting the playlist…',
  'מביא את הפלייליסט… {0} שירים': 'Getting the playlist… {0} songs',
  'מביא את השירים…': 'Getting the songs…',
  'הפלייליסט בספרייה: {0}': 'In your library: {0}',
  'הפלייליסט מעודכן: {0}': 'Up to date: {0}',
  'הוסר מהספרייה: {0}': 'Removed from the library: {0}',
  'אין מקום לעוד פלייליסטים. אפשר להסיר אחד ולנסות שוב': 'No room for more playlists. Remove one and try again',
  'הפלייליסט פרטי או לא קיים. ב־YouTube אפשר לשנות אותו ל״לא רשום״': 'This playlist is private or doesn’t exist. On YouTube it can be changed to “Unlisted”',
  'אין בפלייליסט הזה שירים שאפשר לנגן': 'Nothing in this playlist can be played',
  'לנגן הכול': 'Play all',
  'לערבב': 'Shuffle',
  'לעדכן מ־YouTube': 'Update from YouTube',
  'להסיר מהספרייה': 'Remove from the library',
  'להסיר מ״אהבתי״': 'Remove from Liked',
  // The listener's own playlists
  'פלייליסט חדש': 'New playlist',
  'עריכת פלייליסט': 'Edit playlist',
  'שם הפלייליסט': 'Name of the playlist',
  'הפלייליסט שלי': 'My playlist',
  'קטגוריה': 'Category',
  'קטגוריה אחרת': 'Another category',
  'בלי קטגוריה': 'No category',
  'עוד': 'More',
  'אימון': 'Workout',
  'נסיעה': 'Driving',
  'רגוע': 'Calm',
  'מסיבה': 'Party',
  'ריכוז': 'Focus',
  'אהבה': 'Love',
  'לא עכשיו': 'Not now',
  'ליצור': 'Create',
  'לשמור': 'Save',
  'סיום': 'Done',
  'לפתוח': 'Open',
  'ייבוא': 'Import',
  'לשלוח לחבר': 'Send to a friend',
  'לשלוח בוואטסאפ': 'Send on WhatsApp',
  'להעתיק קישור': 'Copy the link',
  'הקישור הועתק': 'The link was copied',
  'שיר ששלחו לך': 'A song for you',
  'הוספה לפלייליסט': 'Add to a playlist',
  'להסיר מהפלייליסט': 'Remove from the playlist',
  'נוסף ל״{0}״: {1}': 'Added to “{0}”: {1}',
  'הוסר מ״{0}״: {1}': 'Removed from “{0}”: {1}',
  'מתאים לפלייליסט הזה': 'Goes well with this playlist',
  'הצעות אחרות': 'Other suggestions',
  'עוד אין כאן שירים. הסימן של הפלייליסט ליד כל שיר מוסיף אותו לכאן': 'No songs here yet. The playlist sign beside every song adds it here',
  // Kinds of results, and the pages of artists and albums
  'מה לחפש': 'What to look for',
  'הכול': 'All',
  'שירים': 'Songs',
  'קליפים': 'Music videos',
  'הופעות': 'Live',
  'חדשים קודם': 'Newest first',
  'ישנים קודם': 'Oldest first',
  'אלבומים': 'Albums',
  'סינגלים': 'Singles',
  'אמנים וערוצים': 'Artists and channels',
  'אמן': 'Artist',
  'ערוץ': 'Channel',
  '{0} מנויים': '{0} subscribers',
  '{0} צפיות': '{0} views',
  'הכי נצפים': 'Most watched',
  'הכי חדשים': 'Newest',
  'לדף של מי שעשה את זה': 'To the page of who made it',
  'לא מצאתי את הדף של {0}': 'The page of {0} was not found',
  'אלבום': 'Album',
  'סינגל': 'Single',
  '{0} מאזינים בחודש': '{0} monthly listeners',
  'הכי מושמעים': 'Most played',
  'אולי גם יתאים לך': 'You might also like',
  'לא מצאתי כאן שירים שאפשר לנגן': 'Nothing here can be played',
  '{0} הוסר מ״אהבתי״': '{0} was removed from Liked',
  '{0} שע׳ {1} דק׳': '{0} h {1} min',
  '{0} דק׳': '{0} min',
  // The Google account
  'חשבון Google': 'Google account',
  'חיבור': 'Connect',
  'ניתוק': 'Disconnect',
  'ממשיכים בדפדפן…': 'Go on in the browser…',
  'לספרייה': 'To the library',
  'מחובר. {0} פלייליסטים בספרייה': 'Connected. {0} playlists in the library',
  'חשבון Google נותק, והפלייליסטים שלו הוסרו מכאן': 'The Google account is disconnected, and its playlists were removed from here',
  'החיבור לחשבון Google הסתיים. אפשר להתחבר שוב בהגדרות': 'The Google account is no longer connected. Connect it again in the settings',
  'Google מגבילה כמה אפשר לשאול ביום. ננסה שוב מחר': 'Google limits how much can be asked in a day. Try again tomorrow',
  'צריך להפעיל את YouTube Data API בפרויקט ב־Google': 'The YouTube Data API has to be enabled in the Google project',
  'Google לא ענתה כמו שצריך. נסה שוב עוד מעט': 'Google didn’t answer properly. Try again in a while',
  // Sound
  'סוג הצליל': 'Kind of sound',
  'רגיל': 'Normal',
  'בס חזק': 'Big bass',
  'ווקאל': 'Vocals',
  'מסיבה': 'Party',
  'רך': 'Soft',
  'לילה': 'Night',
  'מנגן דרך': 'Playing through',
  'החלפה': 'Change',
  'ברירת המחדל': 'Default',
  'מה ש־Windows בוחר': 'Whatever Windows picks',
  'כרטיס הקול התנתק. ממשיכים כשהוא חוזר': 'The sound card is gone. The song goes on when it’s back',
  'לבחור אחר': 'Pick another',
  // Settings
  'יש גרסה חדשה': 'A new version is ready',
  'עוד לחיצה אחת לסגירה. כפתור הבית שבשלט משאיר את EasyTube מוכן לפעם הבאה': 'Press once more to close. The Home button of the remote keeps EasyTube ready for the next time',
  'זה לוקח כמה שניות. מה ששמעת והרשימות שלך נשארים.': 'It takes a few seconds. What you heard and your lists stay.',
  'גרסה חדשה': 'New version',
  'להפעיל עכשיו': 'Restart now',
  'להורדה': 'Download',
  'שפה': 'Language',
  'איכות': 'Quality',
  'האיכות תשתנה מהשיר הבא': 'The quality changes from the next song',
  'איכות הווידאו': 'Video quality',
  'אור נושם': 'Breathing light',
  'דילוג אוטומטי': 'Auto skip',
  'כפתור ה־X': 'The X button',
  'מה קורה כשסוגרים את החלון': 'What happens when the window is closed',
  'ליד השעון': 'To the tray',
  'סגירה מלאה': 'Quit',
  'המוזיקה ממשיכה, והאפליקציה מחכה ליד השעון': 'The music goes on, and the app waits next to the clock',
  'המוזיקה נעצרת והאפליקציה נסגרת': 'The music stops and the app closes',
  'פתיחה': 'Open',
  'יציאה': 'Quit',
  'עדיין כאן, ליד השעון. ליציאה: לחיצה ימנית על האייקון': 'Still here, next to the clock. To quit: right click on the icon',
  'זמן שנחסך בדילוגים': 'Time saved by skipping',
  'שירים ששמעת': 'Songs you played',
  'ניקוי הרשימה': 'Clear the list',
  'מקשי קיצור': 'Keyboard shortcuts',
  'פרסומות': 'Ads',
  'סאונד': 'Sound',
  'הרשימה נוקתה': 'List cleared',
  'ביטול': 'Undo',
  'שירים בלי פרסומות': 'Songs without ads',
  'רווח': 'Space',
  'עצירה': 'Pause',
  'גלגלת': 'Wheel',
  'קדימה בשיר': 'Forward in the song',
  'אחורה בשיר': 'Back in the song',
  'שיר אחר': 'Another song',
  'גלגלת על הכתוביות': 'Wheel over subtitles',
  'הגודל שלהן': 'Their size',
  // Is everything working?
  'מצב האפליקציה': 'How the app is doing',
  'בודק…': 'Checking…',
  'עובדת': 'Working',
  'נבדקה עכשיו': 'Checked just now',
  'לפני {0} דק׳': '{0} min ago',
  'עוד לא נבדק': 'Not checked yet',
  'כשיתנגן שיר': 'When a song plays',
  'לא הצלחתי לבדוק': 'Couldn’t check',
  'מצב גיבוי': 'Backup mode',
  'עברה פרסומת': 'An ad got in',
  'פרסומת עברה': 'An ad got in',
  'פרסומת אחת עברה, והושתקה. נבדק שוב, והחסימה עובדת': 'One ad got in and was muted. Checked again, and blocking works',
  'YouTube כנראה השתנה. אפשר לחפש שיטה אחרת': 'YouTube has probably changed. Another way can be tried',
  'אין פרסומות, אבל חלק מהשירים יחכו כמה שניות': 'No ads, but some songs wait a few seconds',
  'לתקן': 'Fix',
  'לנסות שוב': 'Try again',
  'לבדוק שוב': 'Check again',
  'מחובר': 'Connected',
  'איטי': 'Slow',
  'אין חיבור': 'No connection',
  'בדוק את האינטרנט. האפליקציה תמשיך לבד כשהוא יחזור': 'Check your internet. The app goes on by itself when it’s back',
  'החיבור ל־YouTube איטי, ושירים עלולים להיפתח לאט': 'The connection to YouTube is slow, songs may open slowly',
  'לא נמצא': 'Not found',
  'מנותק': 'Disconnected',
  'אין סאונד': 'No sound',
  'Windows לא מוצא שום כרטיס קול. בדוק את החיבור': 'Windows finds no sound card. Check that it is plugged in',
  'כרטיס הקול שבחרת לא מחובר. השיר מחכה לו': 'The sound card you picked is unplugged. The song waits for it',
  'כרטיס הקול לא עונה. מנסה לפתוח אותו שוב': 'The sound card doesn’t answer. Trying to open it again',
  'גרסה {0}': 'version {0}',
  // Friends
  'חברים': 'Friends',
  'מחוברים עכשיו': 'Here now',
  'לא מחוברים': 'Not here',
  'ביחד': 'Together',
  'איתך': 'With you',
  'מחכה…': 'Waiting…',
  'ביטול הבקשה': 'Cancel the request',
  'לבקש לשמוע ביחד': 'Ask to listen together',
  'לא מתנגן כלום': 'Nothing is playing',
  'בטלוויזיה': 'On a TV',
  'במחשב': 'On a computer',
  'לפני שעה': 'an hour ago',
  'לפני {0} שעות': '{0} hours ago',
  'אתמול': 'yesterday',
  'לפני {0} ימים': '{0} days ago',
  '{0}: לא עכשיו': '{0}: not now',
  '{0} כבר לא כאן': '{0} is not here any more',
  'אין תשובה מ{0}': 'No answer from {0}',
  'יותר מדי אנשים שומעים שם ביחד': 'Too many people are listening there',
  'להתחיל': 'Start',
  'לראות מה חברים שומעים עכשיו, ולשמוע את זה ביחד: אותו שיר, באותו רגע.': 'See what friends are listening to, and listen together: the same song, at the same moment.',
  'החברים פתוחים בחלון אחר של EasyTube': 'Friends are open in another EasyTube window',
  'אין חיבור לחברים כרגע. מנסים שוב': 'No connection to friends right now. Trying again',
  'שומעים ביחד': 'Listening together',
  'שומעים ביחד עם': 'Listening together with',
  'שומעים ביחד עם {0}': 'Listening together with {0}',
  'עם {0}': 'with {0}',
  'לצאת': 'Leave',
  'מתחברים שוב…': 'Connecting again…',
  '{0} ועוד {1}': '{0} and {1} more',
  'עוד אין כאן חברים. שולחים הזמנה, ומי שמאשר מופיע כאן.': 'No friends here yet. Send an invitation, and whoever accepts appears here.',
  'להזמין חבר': 'Invite a friend',
  'יש לי קוד': 'I have a code',
  'חברים רואים מה אני שומע': 'Friends see what I play',
  'השם שלי': 'My name',
  'שינוי': 'Change',
  'להסיר מהחברים': 'Remove friend',
  '{0} כבר לא ברשימת החברים שלך': '{0} is not on your friends list any more',
  'אחרי הסרה לא רואים אחד את השני. אפשר לחזור עם הזמנה חדשה.': 'After this you don’t see each other. A new invitation brings you back.',
  'איך קוראים לך?': 'What’s your name?',
  'למחוק אותי': 'Delete me',
  'נמחקת מהחברים': 'You were deleted from friends',
  'איך יראו אותך': 'How friends see you',
  'חברים שאישרת רואים את השם, אם אתה מחובר ומה מתנגן. אף אחד אחר לא.': 'Friends you accepted see your name, whether you are here and what plays. Nobody else does.',
  'בוא נשמע מוזיקה ביחד ב־EasyTube': 'Let’s listen to music together on EasyTube',
  'החבר פותח ״חברים״ ב־EasyTube, לוחץ ״יש לי קוד״ וכותב אותו.': 'Your friend opens “Friends” in EasyTube, presses “I have a code” and types it.',
  'בטלוויזיה אין קישורים: שם פותחים ״חברים״, לוחצים ״יש לי קוד״ וכותבים אותו.': 'A TV has no links: there, open “Friends”, press “I have a code” and type it.',
  'הקוד טוב לחבר אחד, למשך שבוע': 'The code is for one friend, and lasts a week',
  'קוד של חבר': 'A friend’s code',
  'הקוד לא נמצא, או שכבר השתמשו בו': 'This code wasn’t found, or was used already',
  'זה הקוד שלך. שולחים אותו לחבר': 'This is your own code. Send it to a friend',
  '{0} כבר ברשימת החברים שלך': '{0} is already your friend',
  'רשימת החברים מלאה': 'The friends list is full',
  'להיות חברים עם {0}?': 'Be friends with {0}?',
  'כן, חברים': 'Yes, friends',
  'תראו אחד אצל השני מי מחובר ומה מתנגן, ותוכלו לשמוע ביחד.': 'You will see when the other is here and what plays, and can listen together.',
  '{0} ברשימת החברים שלך': '{0} is now your friend',
  'לשמוע ביחד עם {0}?': 'Listen together with {0}?',
  'מתנגן שם עכשיו: {0}': 'Playing there now: {0}',
  'עכשיו לא מתנגן שם כלום': 'Nothing is playing there now',
  'בקשה מחבר': 'A friend asks',
  'השיר הבא · הבחירה של {0}': 'Up next · {0}’s pick',
  'הבחירה של {0}: {1}': '{0}’s pick: {1}',
  '{0} · ממשיכים': '{0} · playing',
  '{0} · עצירה': '{0} · paused',
  '{0} · נוסף לתור: {1}': '{0} · added to queue: {1}',
  'החיבור של {0} נותק. ממשיכים לבד': '{0} lost the connection. Playing on alone',
  'השמיעה עם {0} הסתיימה': 'Listening with {0} has ended',
  '{0} כאן': '{0} is here',
};

let isEnglish = false;
const t = (text, ...values) =>
  (isEnglish ? ENGLISH[text] ?? text : text).replace(/\{(\d)\}/g, (_, i) => values[i]);

// Parts of one line, each in its own direction
const inLine = (...parts) => parts.filter(Boolean).map((part) => `${/[\u05d0-\u05ea]/.test(part) ? '\u2067' : '\u2066'}${part}\u2069`).join(' · ');

// Every Hebrew text in the page itself, with the place it stands in.
const HEBREW = /[\u05d0-\u05ea]/;
const written = [];
for (const element of document.querySelectorAll('title, body *')) {
  for (const node of element.childNodes) {
    const text = node.nodeType === Node.TEXT_NODE ? node.data.trim() : '';
    if (HEBREW.test(text)) written.push({ text, set: (value) => (node.data = value) });
  }
  for (const name of ['aria-label', 'title', 'placeholder']) {
    const text = element.getAttribute(name);
    if (text && HEBREW.test(text)) written.push({ text, set: (value) => element.setAttribute(name, value) });
  }
}

function useLanguage(language) {
  isEnglish = language === 'en';
  document.documentElement.lang = language;
  document.documentElement.dir = isEnglish ? 'ltr' : 'rtl';
  for (const { text, set } of written) set(t(text));
}

;
// What to play when nothing was typed yet: songs like the ones that are really listened to.
// Everything is learned here, on this computer.

const FRESH = 6 * 60 * 60_000;
let ideasWait = null; // { left, lists, seeds }: answers still on their way

// The songs that say most about the listener: liked, or heard often and lately. A song
// counts as heard after half a minute (see countHeard), so the ones passed over don't.
function seeds() {
  const isLiked = new Set(saved.liked.map(({ id }) => id));
  const known = new Map([...saved.liked, ...saved.recent].map((song) => [song.id, song]));
  const place = new Map(saved.recent.map(({ id }, i) => [id, i]));
  const weight = ({ id }) => (saved.heard[id] ?? 0) * 2 + (isLiked.has(id) ? 3 : 0) + 2 / (1 + (place.get(id) ?? 60) / 10);
  const all = [...known.values()].filter((song) => !song.video && !isUnwanted(song)); // videos have ideas of their own (videos.js)
  const loved = all.filter(({ id }) => saved.heard[id] || isLiked.has(id));
  const best = (loved.length ? loved : all).sort((a, b) => weight(b) - weight(a));
  const artists = new Set(); // different artists, so the ideas are not all of one kind
  return best.filter((song) => {
    const { artist } = names(song);
    return !artists.has(artist) && artists.add(artist);
  }).slice(0, 4);
}

function countHeard() {
  const { id } = current();
  save({ heard: { ...saved.heard, [id]: (saved.heard[id] ?? 0) + 1 } });
  if (current().video && !byId('rows').querySelector('[data-key="v-you"]')) homes.delete('videos'), homeSide === 'videos' && (homeMadeAt = 0); // now there is something to go by
}

function askForIdeas() {
  const from = seeds();
  const key = from.map(({ id }) => id).sort().join();
  const isFresh = saved.ideas.key === key && saved.ideas.songs.length && Date.now() - saved.ideas.at < FRESH;
  if (isFresh || ideasWait) return;
  ideasWait = { left: Math.max(1, from.length), lists: [], key };
  if (from.length) for (const { id } of from) order('mix', { id, purpose: 'ideas' });
  else order('search', { text: isEnglish ? 'top hits official video' : 'להיטים ישראליים קליפ רשמי', purpose: 'ideas' });
  const asked = ideasWait;
  setTimeout(() => ideasWait === asked && finishIdeas(), 12_000);
}
function takeIdeas(songs) {
  if (!ideasWait) return;
  ideasWait.lists.push(songs ?? []);
  ideasWait.left--;
  if (!ideasWait.left) finishIdeas();
}
function finishIdeas() {
  const { key } = ideasWait;
  const found = ideasWait.lists.map(wanted);
  ideasWait = null;
  const lately = new Set(saved.recent.slice(0, 25).map(({ id }) => id));
  const titles = new Set(); // the same song comes in many versions
  const perArtist = {};
  const songs = [];
  // One from each list in turn.
  for (let i = 0; i < 25 && songs.length < 12; i++) {
    for (const list of found) {
      const song = list[i];
      if (!song || songs.length >= 12 || lately.has(song.id) || song.length > 900) continue;
      const { track, artist } = names(song);
      const title = `${track} ${artist}`.toLowerCase();
      if (titles.has(title)) continue;
      titles.add(title);
      const main = artist.split(/ ו(?=[\u05d0-\u05ea])| and |,|&/)[0].trim();
      perArtist[main] = (perArtist[main] ?? 0) + 1;
      if (perArtist[main] > 3) continue;
      songs.push(slim(song));
    }
  }
  if (!songs.length) return;
  save({ ideas: { at: Date.now(), key, songs } });
  if (view === 'search' && !byId('query').value.trim()) showIdeas();
  else if (IS_TV) atRest(makeIdeas);
  if (view === 'home' && homeSide === 'music' && !rowPlace('you') && key) showHome();
}

// Pictures instead of a list, so there is something to look at and point to.
function showIdeas() {
  asked = '';
  const list = byId('results');
  list.className = 'ideas';
  const row = inRow(); // only full rows
  const isVideos = homeSide === 'videos';
  const good = wanted(isVideos ? (kept['v-you'] ?? kept['v-hot'])?.songs ?? [] : saved.ideas.songs);
  const ideas = good.slice(0, Math.max(1, Math.floor(Math.min(12, good.length) / row)) * row);
  const lately = saved.recent.filter((song) => Boolean(song.video) === isVideos && !isUnwanted(song)).slice(0, row);
  found = [...ideas, ...lately];
  picked = 0;
  // On a TV they are made ahead (makeIdeas), and stay as long as they are the same.
  const sign = `${saved.language} ${homeSide} ${row} ${saved.ideas.key} ${ideas.length} ${found.map(({ id }) => id)}`;
  if (IS_TV && list.firstChild?.sign === sign) return pickIdea(0, true);
  const cards = (songs, from) =>
    songs.map((song, i) => {
      const card = h('li', { role: 'option', 'aria-selected': from + i === 0 }, listCover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']));
      card.addEventListener('click', () => choose(from + i));
      return card;
    });
  const title = (text) => h('li', { className: 'title', role: 'presentation' }, text);
  list.scrollTop = 0;
  list.replaceChildren(
    ...(ideas.length ? [title(isVideos ? t('בשבילך') : saved.ideas.key ? t('לפי מה שאתה שומע') : t('להתחלה')), ...cards(ideas, 0)] : []),
    ...(lately.length ? [title(t(isVideos ? 'צפית לאחרונה' : 'שמעת לאחרונה')), ...cards(lately, ideas.length)] : []),
    ...(found.length ? [] : [h('li', { id: 'hint' }, t('כתוב שם של שיר, אמן או כמה מילים מהשיר'))])
  );
  list.firstChild.sign = sign;
}
// Made while the remote rests, so the search opens as fast as any other place
function makeIdeas() {
  if (view !== 'search' && !byId('query').value.trim() && !pages.length) showIdeas();
}
function pickIdea(i, isAtOnce) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  const cards = [...byId('results').querySelectorAll('[role=option]')];
  cards.forEach((card, at) => card.getAttribute('aria-selected') !== String(at === picked) && card.setAttribute('aria-selected', at === picked));
  cards[picked]?.scrollIntoView({ block: 'nearest', behavior: IS_TV && !isAtOnce ? 'smooth' : 'auto' });
}
const isIdeas = () => byId('results').className === 'ideas';
// How many cards stand in one row right now
const inRow = () => getComputedStyle(byId('results')).gridTemplateColumns.split(' ').length;

;
// What plays after this song: first the songs that were asked for by hand (marked `mine`),
// then the ones that go well with them. No song stands in the queue twice.

const upcoming = () => queue.slice(index + 1);
const isMine = ({ mine }) => mine;

function setUpcoming(songs) {
  const seen = new Set([current().id]);
  const next = songs.filter(({ id }) => !seen.has(id) && seen.add(id));
  const past = queue.slice(0, index).filter(({ id }) => !seen.has(id));
  queue = [...past, current(), ...next];
  index = past.length;
  queueChanged();
}
function queueChanged() {
  save({ queue, index });
  showScreens();
  showNext();
  tellRoom('next');
  if (view === 'library' && shownList === QUEUE && !dragged) showLibrary(true);
}

// Another song right now. What was asked for by hand still comes after it.
function playNow(song) {
  const others = ({ id }) => id !== song.id;
  const past = queue.slice(Math.max(0, index - 20), index + 1).filter(others);
  queue = [...past, slim(song), ...upcoming().filter(isMine).filter(others)];
  playAt(past.length);
}
function playList(songs, at = 0) {
  const mine = upcoming().filter(({ mine: wanted, id }) => wanted && id !== songs[at].id);
  const taken = new Set(mine.map(({ id }) => id));
  const past = songs.slice(0, at).filter(({ id }) => !taken.has(id)).map(slim);
  queue = [...past, slim(songs[at]), ...mine, ...songs.slice(at + 1).filter(({ id }) => !taken.has(id)).map(slim)];
  playAt(past.length);
}
function addSong(song, isNext) {
  if (!current()) return playNow(song);
  if (song.id === current().id) return toast(t('השיר הזה מתנגן עכשיו'));
  const before = upcoming();
  const rest = before.filter(({ id }) => id !== song.id);
  rest.splice(isNext ? 0 : rest.filter(isMine).length, 0, { ...slim(song), mine: true });
  setUpcoming(rest);
  know('queue');
  toast(t(isNext ? 'הבא בתור: {0}' : 'נוסף לתור: {0}', names(song).track), t('ביטול'), () => setUpcoming(before));
}
function removeSong(song) {
  const before = upcoming();
  setUpcoming(before.filter(({ id }) => id !== song.id));
  toast(t('ירד מהתור: {0}', names(song).track), t('ביטול'), () => setUpcoming(before));
}
// The others keep their places, also those that stood before it.
function playFromQueue(song) {
  setUpcoming([song, ...upcoming()]);
  step(1);
}

// --- Not the same songs again ---

const LATELY = 4 * 60 * 60_000;
const plainText = (text) => ` ${text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’׳"״]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
function signsOf(song) {
  const { track, artist } = names(song);
  const bare = plainText(track.replace(/[([{][^)\]}]*[)\]}]/g, ' ')); // "(Live)"
  return { track: bare.trim() ? bare : plainText(track), artist: plainText(artist), all: plainText(`${song.title} ${song.author}`) };
}
// One song in two videos: a clip and its lyrics, a concert, a cover. The name and the artist
// of one of them are both written on the other.
function isSameSong(a, b) {
  const isIn = (one, other) =>
    (other.track.includes(one.track) && other.all.includes(one.artist)) ||
    (other.artist.includes(one.track) && other.track.includes(one.artist)); // "song - artist"
  if ([a, b].some(({ track, artist }) => artist.includes(track) || track.includes(artist))) return a.track === b.track && a.artist === b.artist;
  return isIn(a, b) || isIn(b, a);
}
function freshOf(songs) {
  const inQueue = new Set(queue.map(({ id }) => id));
  const able = songs.filter(({ id, length }) => !inQueue.has(id) && length < 1200);
  const lately = saved.recent.filter(({ at }) => Date.now() - at < LATELY);
  const known = [...queue, ...lately].map(signsOf);
  const fresh = able.filter((song) => {
    const signs = signsOf(song);
    return !known.some((other) => isSameSong(signs, other)) && known.push(signs);
  });
  // The music never stops: when almost everything was heard already, it is heard again.
  return fresh.length > 2 ? fresh : [...fresh, ...able.filter((song) => !fresh.includes(song))];
}

// --- Buttons on a song in a list ---

const EXTRAS = {
  next: { label: 'לנגן אחרי השיר הזה', path: '<path d="M20 7h-8M20 12h-8M20 17H4" /><path class="solid" d="M8.500 5v9L3.500 9.500z" />', run: (song) => addSong(song, true) },
  add: { label: 'להוסיף לתור', path: '<path d="M20 7H4M20 12H4M20 17h-7M6.500 14v6M3.500 17h6" />', run: (song) => addSong(song) },
  keep: { label: 'הוספה לפלייליסט', path: '<rect x="3.500" y="7.500" width="13" height="13" rx="3" /><path d="M8 4h9.500A2.500 2.500 0 0 1 20 6.500V16M10 11v6M7 14h6" />', run: (song) => openKeeper(song), isQuiet: true },
  take: { label: 'הוספה לפלייליסט', path: '<path d="M12 5v14M5 12h14" />', run: (song) => takeSuggestion(song), isQuiet: true },
  drop: { label: 'להסיר מהפלייליסט', path: '<path d="M6.500 6.500l11 11M17.500 6.500l-11 11" />', run: (song) => dropSong(song), isQuiet: true },
  unlike: { label: 'להסיר מ״אהבתי״', path: '<path class="solid" d="M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z" />', run: (song) => unlike(song) },
  restore: { label: 'להחזיר להמלצות', path: '<path d="M9 7 4.500 11.500 9 16M4.500 11.500H15a4.500 4.500 0 0 1 0 9h-3" />', run: (song) => restoreSong(song) },
  remove: { label: 'להוריד מהתור', path: '<path d="M6.500 6.500l11 11M17.500 6.500l-11 11" />', run: removeSong },
};
const drawing = (path) => `<svg viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
// They are most of what a row is made of, and are seen only where one stands. So on a TV a row gets them then,
// and until then keeps their place.
function extras(song, kinds, isNow = !IS_TV) {
  if (isNow) return h('div', { className: 'extras' }, ...extraButtons(song, kinds));
  const place = h('div', { className: 'extras later', style: `--count: ${kinds.length}` });
  place.fill = () => {
    place.fill = null;
    place.classList.remove('later');
    place.append(...extraButtons(song, kinds));
  };
  return place;
}
const fillExtras = (row) => row?.querySelector('.extras.later')?.fill();
function extraButtons(song, kinds) {
  return kinds.map((kind) => {
    const { label, path, run, isQuiet } = EXTRAS[kind];
    const button = h('button', { type: 'button', 'data-kind': kind, title: t(label), 'aria-label': t(label) });
    button.selahHtml = drawing(path);
    button.addEventListener('mousedown', (event) => event.preventDefault()); // the search field keeps the keyboard
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      run(typeof song === 'function' ? song() : song);
      if (isQuiet) return;
      button.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
      setTimeout(() => (button.selahHtml = drawing(path)), 1500);
    });
    return button;
  });
}

// --- Dragging a song to another place in the queue ---

let dragged = null;
let wasDragged = false; // the click at the end of a drag is not a click
function canDrag(row, take = takeOrder) {
  row.addEventListener('pointerdown', (event) => {
    if (event.button || event.target.closest('button')) return;
    const list = row.parentElement;
    let pointer = event.clientY;
    const inList = () => pointer - list.getBoundingClientRect().top + list.scrollTop;
    const from = inList();
    let grip = 0; // from the top of the row to the mouse
    let timer;

    const swap = (other, isAfter) => {
      const old = other.offsetTop;
      other[isAfter ? 'after' : 'before'](row);
      other.animate([{ transform: `translateY(${old - other.offsetTop}px)` }, { transform: 'none' }], { duration: 190, easing: 'ease-out' });
    };
    const follow = () => {
      const { top, bottom } = list.getBoundingClientRect();
      list.scrollTop += pointer < top + 50 ? -9 : pointer > bottom - 50 ? 9 : 0;
      for (let next; (next = row.nextElementSibling) && inList() > next.offsetTop + next.offsetHeight / 2; ) swap(next, true);
      for (let last; (last = row.previousElementSibling)?.previousElementSibling || last?.dataset.id; ) {
        if (inList() > last.offsetTop + last.offsetHeight / 2) break;
        swap(last, false);
      }
      row.style.transform = `translateY(${inList() - grip - row.offsetTop}px)`;
    };
    const move = ({ clientY }) => {
      pointer = clientY;
      if (dragged || Math.abs(inList() - from) < 6) return;
      dragged = row;
      grip = from - row.offsetTop;
      row.classList.add('dragged');
      timer = setInterval(follow, 16);
    };
    const drop = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', drop);
      document.removeEventListener('pointercancel', drop);
      clearInterval(timer);
      if (!dragged) return;
      dragged = null;
      wasDragged = true;
      setTimeout(() => (wasDragged = false));
      take(list, row);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', drop);
    document.addEventListener('pointercancel', drop);
  });
}
// A song belongs to the part of the list it was put in. The song that plays may have changed
// in the meantime, so the places are read from the list, and the songs from the queue.
function takeOrder(list, row) {
  const songs = new Map(upcoming().map((song) => [song.id, song]));
  const rows = [...list.children];
  const border = rows.findIndex((part) => part.dataset.part === 'rest');
  const ordered = [];
  rows.forEach(({ dataset: { id } }, at) => {
    const song = songs.get(id);
    if (!song) return;
    songs.delete(id);
    const mine = border < 0 ? isMine(song) || (rows[at] === row && at === 0) : at < border;
    ordered.push(mine ? { ...slim(song), mine, ...(song.by && { by: song.by }) } : slim(song));
  });
  setUpcoming([...ordered, ...songs.values()]);
}

// --- The end of a song: what comes next, and two other ways to go on ---

const OFFERED = 20; // seconds before the end
let offered = { id: '', songs: [] };

function songEnd() {
  const { length } = state;
  const last = saved.skipping && segments.find(({ end, isDone }) => !isDone && end > length - 1.5);
  return last ? last.start : length;
}
// The others are by other artists, so there is something to choose between.
function pickOffers() {
  const [next, ...others] = upcoming();
  const artists = new Set([names(next).artist]);
  const near = others.filter((song) => !isMine(song)).slice(0, 15);
  const different = near.filter((song) => !artists.has(names(song).artist) && artists.add(names(song).artist));
  return [next, ...new Set([...different, ...near])].slice(0, 3);
}
function showOffers() {
  const left = songEnd() - state.time;
  const next = queue[index + 1];
  const isNear = saved.offers && isStarted && state.isReady && next && state.length > 60 && left < OFFERED + 6;
  if (isNear && (offered.id !== current().id || !offered.songs.some(({ id }) => id === next.id))) {
    // Whoever chose the next song by hand is not asked again.
    offered = { id: current().id, songs: isMine(next) ? [] : pickOffers() };
    drawOffers();
  }
  const isShown = Boolean(isNear && left < OFFERED && offered.songs.length > 1);
  classList.toggle('offering', isShown);
  if (byId('offers').inert === isShown) byId('offers').inert = !isShown;
  if (isShown) byId('offers').style.setProperty('--left', `${Math.max(0, Math.min(1, 1 - left / OFFERED)) * 100}%`);
}
function drawOffers() {
  byId('offers').replaceChildren(
    ...offered.songs.map((song) => {
      const button = h('button', { type: 'button' }, h('i', {}, cover(song.id)), h('b', { dir: 'auto' }, names(song).track), h('span', {}, names(song).artist));
      button.addEventListener('click', () => {
        if (queue[index + 1]?.id === song.id) return step(1);
        setUpcoming([{ ...slim(song), mine: true }, ...upcoming()]);
        markOffer();
      });
      return button;
    })
  );
  markOffer();
}
function markOffer() {
  [...byId('offers').children].forEach((button, i) => {
    const isNext = offered.songs[i].id === queue[index + 1]?.id;
    button.setAttribute('aria-pressed', isNext);
    button.title = t(isNext ? 'לנגן עכשיו' : 'לנגן אחרי השיר הזה');
  });
}

;
// The listener's own playlists: from a link to YouTube, or from their Google account.
// They are only read. What is changed here never changes anything there.

const STALE = 6 * 60 * 60_000;
const unpack = ([id, title, author, length, video]) => ({ id, title, author, length, ...(video && { video: true }) });
let playlists = JSON.parse(localStorage.getItem('playlists') ?? '[]').map((list) => ({ ...list, songs: list.songs?.map(unpack) ?? null }));
let hiddenLists = JSON.parse(localStorage.getItem('playlists-hidden') ?? '[]');
let account = { isReady: false, isConnected: false, name: '' };
const coming = new Map(); // id -> whether the listener asked for it and waits

// Kept apart from the rest, which is written much more often, and as short as possible.
function keepPlaylists() {
  try {
    localStorage.setItem('playlists', JSON.stringify(playlists.map((list) => ({ ...list, songs: list.songs?.map(({ id, title, author, length, video }) => (video ? [id, title, author, length, 1] : [id, title, author, length])) ?? null }))));
    localStorage.setItem('playlists-hidden', JSON.stringify(hiddenLists));
    return true;
  } catch {
    toast(t('אין מקום לעוד פלייליסטים. אפשר להסיר אחד ולנסות שוב'));
    return false;
  }
}
const playlistOf = (id) => (id === DISLIKED ? dislikedList() : playlists.find((list) => list.id === id));
const nameOf = (list) => (list.isLikes ? t('לייקים מ־YouTube') : list.name || t('פלייליסט'));

function playlistIn(text) {
  const words = text.trim();
  return /(?:youtube\.com|youtu\.be)\/\S*[?&]list=([\w-]{10,80})/.exec(words)?.[1] ?? /^(?:PL|OLAK5uy_|RDCLAK5uy_)[\w-]{10,70}$/.exec(words)?.[0] ?? '';
}

// --- From a link ---

function importPlaylist(id) {
  isPasting = false;
  if (id === 'LL' || id === 'WL') return sayProblem('missing');
  if (playlistOf(id)) return openPlaylist(id);
  if (coming.get(id)) return;
  coming.set(id, true);
  toast(t('מביא את הפלייליסט…'), undefined, undefined, 60_000);
  order('playlist', { id });
  if (view === 'library') showLibrary(true);
}
function takePlaylist({ id, name, songs, got, problem }) {
  if (!coming.has(id)) return;
  const isWaiting = coming.get(id);
  if (got) return isWaiting && toast(t('מביא את הפלייליסט… {0} שירים', got.toLocaleString('en')), undefined, undefined, 60_000);
  coming.delete(id);
  const known = playlistOf(id);
  if (problem) {
    if (isWaiting) sayProblem(problem);
    return drawPlaylists(id);
  }
  if (known) Object.assign(known, { name, songs, at: Date.now() });
  else playlists = [{ id, name, from: 'link', songs, at: Date.now() }, ...playlists];
  if (!keepPlaylists() && !known) playlists.shift();
  else if (isWaiting && !known) {
    openPlaylist(id);
    toast(t('הפלייליסט בספרייה: {0}', songCount(songs.length)));
  } else {
    if (isWaiting) toast(t('הפלייליסט מעודכן: {0}', songCount(songs.length)));
    drawPlaylists(id);
  }
}
const PROBLEMS = {
  missing: 'הפלייליסט פרטי או לא קיים. ב־YouTube אפשר לשנות אותו ל״לא רשום״',
  empty: 'אין בפלייליסט הזה שירים שאפשר לנגן',
  offline: 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב',
  signedOut: 'החיבור לחשבון Google הסתיים. אפשר להתחבר שוב בהגדרות',
  quota: 'Google מגבילה כמה אפשר לשאול ביום. ננסה שוב מחר',
  notEnabled: 'צריך להפעיל את YouTube Data API בפרויקט ב־Google',
  failed: 'Google לא ענתה כמו שצריך. נסה שוב עוד מעט',
};
const sayProblem = (problem) => problem !== 'cancelled' && toast(t(PROBLEMS[problem] ?? PROBLEMS.failed), undefined, undefined, 8000);

// --- From the account ---

async function askAccount(action, about) {
  const { answer, problem } = await bridge.google(action, about);
  if (problem === 'signedOut') {
    account = { ...account, isConnected: false };
    showAccount();
  }
  return { answer, problem };
}
let isConnecting = false;
let accountAt = 0; // when the names of the playlists were read last
async function connectAccount() {
  if (isConnecting) return bridge.google('cancel');
  isConnecting = true;
  showAccount();
  const { answer, problem } = await askAccount('connect');
  isConnecting = false;
  if (answer) account = answer;
  showAccount();
  if (problem) return sayProblem(problem);
  hiddenLists = [];
  await readAccount(true);
}
async function disconnectAccount() {
  const { answer } = await askAccount('disconnect');
  if (answer) account = answer;
  accountAt = 0;
  playlists = playlists.filter(({ from }) => from !== 'google');
  keepPlaylists();
  showAccount();
  drawPlaylists();
  toast(t('חשבון Google נותק, והפלייליסטים שלו הוסרו מכאן'));
}
async function readAccount(isAsked) {
  if (!account.isConnected || (!isAsked && Date.now() - accountAt < 10 * 60_000)) return;
  accountAt = Date.now();
  const { answer, problem } = await askAccount('playlists');
  if (problem) {
    accountAt = 0;
    return isAsked && sayProblem(problem);
  }
  const theirs = answer.filter(({ id }) => !hiddenLists.includes(id)).map((list) => {
    const known = playlistOf(list.id);
    // Songs came or went: they are read again when the playlist is opened.
    return { ...list, from: 'google', songs: known?.songs ?? null, at: known && known.count === list.count ? known.at : 0 };
  });
  const ids = new Set(theirs.map(({ id }) => id));
  playlists = [...playlists.filter(({ id, from }) => from !== 'google' && !ids.has(id)), ...theirs];
  keepPlaylists();
  drawPlaylists();
  if (isAsked) toast(t('מחובר. {0} פלייליסטים בספרייה', theirs.length), t('לספרייה'), () => goTo('library'), 8000);
}
function showAccount() {
  byId('account').hidden = !account.isReady;
  byId('account-name').textContent = isConnecting ? t('ממשיכים בדפדפן…') : account.isConnected ? account.name : '';
  byId('account-do').textContent = t(isConnecting ? 'ביטול' : account.isConnected ? 'ניתוק' : 'חיבור');
}

// --- Both ---

async function updatePlaylist(list, isAsked) {
  if (coming.has(list.id)) return;
  coming.set(list.id, isAsked);
  if (isAsked) toast(t('מביא את הפלייליסט…'), undefined, undefined, 60_000);
  if (list.from === 'link') return order('playlist', { id: list.id });
  const { answer: songs, problem } = await askAccount('songs', { id: list.id, isLikes: list.isLikes });
  coming.delete(list.id);
  const known = playlistOf(list.id); // may have been removed meanwhile
  if (!known) return;
  if (problem) {
    if (isAsked || !known.songs) sayProblem(problem);
    known.at = Date.now() - STALE + 5 * 60_000; // not again right away
    known.songs ??= [];
  } else {
    Object.assign(known, { songs, at: Date.now() });
    keepPlaylists();
    if (isAsked) toast(t('הפלייליסט מעודכן: {0}', songCount(songs.length)));
  }
  drawPlaylists(list.id);
}
function removePlaylist(list) {
  const before = { playlists, hiddenLists };
  playlists = playlists.filter((other) => other !== list);
  if (list.from === 'google') hiddenLists = [...hiddenLists, list.id];
  shownList = 0;
  keepPlaylists();
  drawPlaylists();
  toast(t('הוסר מהספרייה: {0}', nameOf(list)), t('ביטול'), () => {
    ({ playlists, hiddenLists } = before);
    keepPlaylists();
    openPlaylist(list.id);
  });
}
function openPlaylist(id) {
  shownList = id;
  goTo('library');
}
// Draws the library again if it is seen, and keeps the place in it.
function drawPlaylists(id) {
  if (view === 'library' && (!id || id === shownList || !playlistOf(shownList))) showLibrary(true);
}
function shuffled(songs) {
  const mixed = [...songs];
  for (let i = mixed.length - 1; i > 0; i--) {
    const other = Math.floor(Math.random() * (i + 1));
    [mixed[i], mixed[other]] = [mixed[other], mixed[i]];
  }
  return mixed;
}

// What stands above the songs: play, mix, and for a playlist also update and remove
function listBar(name, songs, list) {
  const start = (chosen) => {
    playList(chosen);
    goTo('now');
  };
  const button = (label, path, run, className = '') => {
    const element = h('button', { type: 'button', className, title: t(label), 'aria-label': t(label) });
    element.selahHtml = drawing(path);
    element.addEventListener('click', run);
    return element;
  };
  const seconds = songs.reduce((sum, { length }) => sum + length, 0);
  const hours = Math.floor(seconds / 3600);
  const time = hours ? t('{0} שע׳ {1} דק׳', hours, Math.round((seconds % 3600) / 60)) : t('{0} דק׳', Math.round(seconds / 60));
  return h('li', { className: 'bar' },
    h('div', {}, h('b', { dir: 'auto' }, name), h('span', {}, inLine(isOwn(list) && list.category && categoryName(list.category), songCount(songs.length), songs.length && time))),
    h('div', { className: 'do' },
      ...(songs.length ? [
        button('לנגן הכול', '<path class="solid" d="M8 5v14l11-7z" />', () => start(songs), 'main'),
        button('לערבב', '<path d="M3 7h3.500c5.500 0 5.500 10 11 10H21M3 17h3.500c1.800 0 3-1 4-2.300M13.500 9.300c1-1.300 2.200-2.300 4-2.300H21M18.500 4.500 21 7l-2.500 2.500M18.500 14.500 21 17l-2.500 2.500" />', () => start(shuffled(songs))),
      ] : []),
      ...(isOwn(list) ? [
        button('עריכת פלייליסט', '<path d="M5 19l1-4L16.500 4.500a2 2 0 0 1 3 3L9 18z" />', () => openMaker({ list })),
        button('להסיר מהספרייה', '<path d="M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5" />', () => removePlaylist(list)),
      ] : list ? [
        button('לעדכן מ־YouTube', '<path d="M19.500 12a7.500 7.500 0 1 1-2.200-5.300L19.500 9M19.500 4.500V9H15" />', () => updatePlaylist(list, true)),
        button('להסיר מהספרייה', '<path d="M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5" />', () => removePlaylist(list)),
      ] : [])
    )
  );
}

// --- Their place in the library ---

let isPasting = false;
function pasteField() {
  const input = h('input', { type: 'text', placeholder: t('להדביק קישור לפלייליסט'), autocomplete: 'off', spellcheck: false, dir: 'auto', 'aria-label': t('להדביק קישור לפלייליסט') });
  const close = () => {
    isPasting = false;
    drawPlaylists();
  };
  input.addEventListener('input', () => {
    const id = playlistIn(input.value);
    if (id) importPlaylist(id);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
    if (event.key !== 'Enter') return;
    const id = playlistIn(input.value);
    if (id) importPlaylist(id);
    else if (input.value.trim()) toast(t('זה לא נראה כמו קישור לפלייליסט'));
  });
  input.addEventListener('blur', () => setTimeout(() => isPasting && !input.value && input.isConnected && close(), 150));
  setTimeout(() => input.focus());
  // A link that was copied already only waits for Enter.
  navigator.clipboard.readText().then((text) => {
    if (!input.value && playlistIn(text)) input.value = text.trim();
    input.select();
  }, () => {});
  return input;
}
function note() {
  const holder = h('span', {});
  holder.selahHtml = drawing('<path d="M9.500 17.500V6l9-2v11.500" /><circle cx="7" cy="17.500" r="2.500" /><circle cx="16" cy="15.500" r="2.500" />');
  return holder.firstChild;
}
function playlistPart() {
  const add = h('button', { type: 'button', className: 'import' });
  add.selahHtml = `${drawing('<path d="M12 5v14M5 12h14" />')}`;
  add.append(t('ייבוא'));
  add.title = t('ייבוא מ־YouTube');
  add.addEventListener('click', () => {
    isPasting = true;
    showLibrary(true);
  });
  const make = h('button', { type: 'button', className: 'import make' });
  make.selahHtml = drawing('<path d="M12 5v14M5 12h14" />');
  make.append(t('פלייליסט חדש'));
  make.addEventListener('click', () => openMaker());
  const row = (list) => {
    const first = list.id === DISLIKED ? null : list.songs?.[0]?.id ?? list.cover;
    const count = list.songs?.length ?? list.count;
    const button = h('button', { type: 'button', 'aria-pressed': list.id === shownList },
      isOwn(list) ? picturesOf(list) : h('i', {}, first ? h('img', { alt: '', draggable: false, loading: 'lazy', src: `https://i.ytimg.com/vi/${first}/mqdefault.jpg` }) : list.id === DISLIKED ? document.querySelector('[data-do=dislike] svg').cloneNode(true) : note()),
      h('b', { dir: 'auto' }, nameOf(list)), h('small', {}, coming.has(list.id) ? '…' : count === undefined ? '' : count.toLocaleString('en')));
    button.addEventListener('click', () => {
      shownList = list.id;
      showLibrary();
    });
    return h('li', {}, button);
  };
  // The listener's own ones by their categories, and then all the others
  const own = ownLists();
  const others = [...playlists.filter((list) => !isOwn(list)), dislikedList()].filter(Boolean);
  const title = (text) => h('li', { className: 'part' }, text);
  const names = [...new Set(own.map(({ category }) => category ?? ''))].sort((a, b) => !a - !b);
  const rows = [
    ...names.flatMap((name) => [...(name || names.length > 1 ? [title(name ? categoryName(name) : t('בלי קטגוריה'))] : []), ...own.filter(({ category }) => (category ?? '') === name).map(row)]),
    ...(own.length && others.length ? [title(t('עוד'))] : []),
    ...others.map(row),
  ];
  return h('section', { id: 'mine' }, h('header', {}, h('h2', {}, t('הפלייליסטים שלי')), ...(isPasting ? [pasteField()] : [h('div', { className: 'ways' }, make, add)])), h('ul', {}, ...rows));
}
document.addEventListener('paste', (event) => {
  if (event.target.closest?.('input')) return;
  const id = playlistIn(event.clipboardData.getData('text'));
  if (id) importPlaylist(id);
});

;
// Playlists that the listener makes here, each with a name and a category. They stand among
// the other playlists, and are kept only on this computer.

const CATEGORIES = ['אימון', 'נסיעה', 'רגוע', 'מסיבה', 'ריכוז', 'אהבה'];
const isOwn = (list) => list?.from === 'mine';
const ownLists = () => playlists.filter(isOwn);
const isKept = (list, song) => list.songs.some(({ id }) => id === song.id);
// The ready categories are written in the language of the room; the others as they were typed.
const categoryName = (category) => (CATEGORIES.includes(category) ? t(category) : category);
const categories = () => [...new Set([...CATEGORIES, ...ownLists().map(({ category }) => category).filter(Boolean)])];

function saveOwn() {
  const isSaved = keepPlaylists();
  drawPlaylists();
  return isSaved;
}
function changeSongs(list, songs) {
  list.songs = songs;
  list.at = Date.now();
  return saveOwn();
}
function keepSong(list, song) {
  if (isKept(list, song)) return;
  const before = list.songs;
  if (!changeSongs(list, [...before, slim(song)])) return changeSongs(list, before);
  toast(t('נוסף ל״{0}״: {1}', nameOf(list), names(song).track), t('ביטול'), () => changeSongs(list, list.songs.filter(({ id }) => id !== song.id)));
}
function dropSong(song) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  const place = list.songs.findIndex(({ id }) => id === song.id);
  changeSongs(list, list.songs.filter(({ id }) => id !== song.id));
  toast(t('הוסר מ״{0}״: {1}', nameOf(list), names(song).track), t('ביטול'), () => {
    const others = list.songs.filter(({ id }) => id !== song.id);
    changeSongs(list, [...others.slice(0, place), slim(song), ...others.slice(place)]);
  });
}
// After a song was dragged. The rows under the list are only suggestions.
function takeOwnOrder(rows) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  const songs = new Map(list.songs.map((song) => [song.id, song]));
  const ordered = [...rows.children].map(({ dataset }) => songs.get(dataset.id)).filter(Boolean);
  changeSongs(list, [...new Set([...ordered, ...list.songs])]);
}

// --- A small window over the room: to make a list, and to choose one ---

let sheetFrom = null; // what had the keyboard before
const isSheetOpen = () => !byId('sheet').hidden;
function openSheet(title, ...parts) {
  if (!isSheetOpen()) sheetFrom = document.activeElement;
  byId('sheet').replaceChildren(h('div', { className: 'paper' }, h('h2', {}, title), ...parts));
  byId('sheet').onclick = ({ target }) => target === byId('sheet') && closeSheet();
  byId('sheet').hidden = false;
}
function closeSheet() {
  byId('sheet').hidden = true;
  byId('sheet').replaceChildren();
  if (sheetFrom?.isConnected && sheetFrom !== document.body) sheetFrom.focus();
  sheetFrom = null;
}
const wordButton = (label, run, className = '') => {
  const button = h('button', { type: 'button', className }, label);
  button.addEventListener('click', run);
  return button;
};

// A new playlist, or another name and category for one that is there
function openMaker({ list, song } = {}) {
  let category = list?.category ?? '';
  const input = h('input', { type: 'text', maxLength: 60, autocomplete: 'off', spellcheck: false, dir: 'auto', placeholder: t('שם הפלייליסט'), 'aria-label': t('שם הפלייליסט'), value: list?.name ?? '' });
  const other = h('input', { type: 'text', maxLength: 24, autocomplete: 'off', spellcheck: false, dir: 'auto', className: 'other', placeholder: t('קטגוריה אחרת'), 'aria-label': t('קטגוריה אחרת') });
  const chips = h('div', { className: 'chips', role: 'group', 'aria-label': t('קטגוריה') });
  const draw = () => chips.replaceChildren(...categories().map((name) => {
    const chip = wordButton(categoryName(name), () => {
      category = category === name ? '' : name;
      other.value = '';
      mark();
    });
    chip.dataset.name = name;
    return chip;
  }), other);
  const mark = () => {
    for (const chip of chips.querySelectorAll('button')) chip.setAttribute('aria-pressed', !other.value.trim() && chip.dataset.name === category);
  };
  const finish = () => {
    const chosen = other.value.trim() || category;
    const name = input.value.trim() || (chosen ? categoryName(chosen) : t('הפלייליסט שלי'));
    closeSheet();
    if (list) {
      Object.assign(list, { name, category: chosen });
      return saveOwn();
    }
    const made = { id: `mine-${Date.now().toString(36)}`, name, category: chosen, from: 'mine', songs: song ? [slim(song)] : [], at: Date.now() };
    playlists = [made, ...playlists];
    if (!saveOwn()) return playlists.shift();
    if (!song) return openPlaylist(made.id);
    toast(t('נוסף ל״{0}״: {1}', name, names(song).track), t('לפתוח'), () => openPlaylist(made.id));
  };
  for (const field of [input, other]) {
    field.addEventListener('keydown', (event) => event.key === 'Enter' && finish());
    field.addEventListener('input', mark);
  }
  draw();
  mark();
  openSheet(t(list ? 'עריכת פלייליסט' : 'פלייליסט חדש'), ...(song ? [songLine(song)] : []), input, h('h3', {}, t('קטגוריה')), chips,
    h('div', { className: 'ends' }, wordButton(t('לא עכשיו'), closeSheet), wordButton(t(list ? 'לשמור' : 'ליצור'), finish, 'main')));
  setTimeout(() => {
    input.focus();
    input.select();
  });
}
const songLine = (song) => h('div', { className: 'song' }, smallCover(song.id), songText(names(song)));

// In which of the lists a song is. Pressing one puts it in, or takes it out.
function openKeeper(song) {
  if (!song) return;
  if (!ownLists().length) return openMaker({ song });
  const rows = ownLists().map((list) => {
    const button = h('button', { type: 'button' }, picturesOf(list), h('b', { dir: 'auto' }, nameOf(list)), h('small', {}, categoryName(list.category ?? '')), h('i', { className: 'check' }));
    button.lastChild.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
    const mark = () => button.setAttribute('aria-pressed', isKept(list, song));
    button.addEventListener('click', () => {
      changeSongs(list, isKept(list, song) ? list.songs.filter(({ id }) => id !== song.id) : [...list.songs, slim(song)]);
      mark();
    });
    mark();
    return h('li', {}, button);
  });
  const add = wordButton('', () => openMaker({ song }), 'new');
  add.selahHtml = drawing('<path d="M12 5v14M5 12h14" />');
  add.append(t('פלייליסט חדש'));
  openSheet(t('הוספה לפלייליסט'), songLine(song), h('ul', {}, ...rows), h('div', { className: 'ends' }, add, wordButton(t('סיום'), closeSheet, 'main')));
}
// The first four songs, as the cover
function picturesOf(list) {
  const ids = list.songs.slice(0, 4).map(({ id }) => id);
  const holder = h('i', { className: ids.length === 4 ? 'four' : '' });
  if (!ids.length) holder.append(note());
  else holder.append(...(ids.length === 4 ? ids : ids.slice(0, 1)).map(smallCover));
  return holder;
}

// --- What would go well with a playlist ---

const SUGGESTED = 6;
const FITTING = { אימון: 'workout', מסיבה: 'party', רגוע: 'calm', ריכוז: 'calm' }; // rows of the home
const pools = new Map(); // id of the list -> songs, the best first
let poolWait = null; // { id, left, lists }
function suggestionsFor(list) {
  if (!pools.has(list.id)) {
    pools.set(list.id, []);
    askForPool(list);
  }
  const known = list.songs.map(signsOf);
  const perArtist = {};
  return wanted(pools.get(list.id)).filter((song) => {
    const signs = signsOf(song);
    if (isKept(list, song) || known.some((other) => isSameSong(signs, other))) return false;
    const { artist } = names(song);
    perArtist[artist] = (perArtist[artist] ?? 0) + 1;
    return perArtist[artist] < 3 && known.push(signs);
  }).slice(0, SUGGESTED);
}
function askForPool(list) {
  const from = shuffled(list.songs).slice(0, 3);
  if (!from.length) {
    // Nothing is in it yet: what is loved most, and songs of its category
    const heard = [...saved.recent].filter(({ id }) => saved.heard[id] > 1);
    const loved = shuffled([...new Map([...saved.liked, ...heard].map((song) => [song.id, song])).values()]);
    pools.set(list.id, mixOf([kept[FITTING[list.category]]?.songs ?? [], loved, saved.ideas.songs]));
    return;
  }
  poolWait = { id: list.id, left: from.length, lists: [] };
  const asked = poolWait;
  for (const { id } of from) order('mix', { id, purpose: 'fit' });
  setTimeout(() => poolWait === asked && finishPool(), 9000);
}
const mixOf = (lists) => {
  const mixed = [];
  for (let i = 0; i < 30; i++) for (const list of lists) if (list[i]) mixed.push(list[i]);
  return [...new Map(mixed.filter(({ length }) => length < 900).map((song) => [song.id, song])).values()];
};
function takeFitting(songs) {
  if (!poolWait) return;
  poolWait.lists.push(songs ?? []);
  if (!--poolWait.left) finishPool();
}
function finishPool() {
  const { id, lists } = poolWait;
  poolWait = null;
  const more = mixOf(lists);
  if (more.length) pools.set(id, more);
  drawPlaylists(id);
}
function suggestionRows(list) {
  const songs = suggestionsFor(list);
  // The first songs change what fits, and so does every fifth one.
  if (!songs.length) return [];
  const again = h('button', { type: 'button', className: 'again', title: t('הצעות אחרות'), 'aria-label': t('הצעות אחרות') });
  again.selahHtml = drawing('<path d="M19.500 12a7.500 7.500 0 1 1-2.200-5.300L19.500 9M19.500 4.500V9H15" />');
  again.addEventListener('click', () => {
    if (!list.songs.length) pools.delete(list.id);
    else {
      const seen = new Set(songs.map(({ id }) => id));
      const rest = pools.get(list.id).filter(({ id }) => !seen.has(id));
      pools.set(list.id, rest);
      if (rest.length < SUGGESTED * 2) askForPool(list);
    }
    drawPlaylists(list.id);
  });
  return [
    h('li', { className: 'title', 'data-part': 'fitting' }, t('מתאים לפלייליסט הזה'), again),
    ...songs.map((song) => {
      const row = h('li', { 'data-id': song.id, className: 'fitting' }, smallCover(song.id), songText(names(song)), extras(song, ['take'], true), h('span', {}, clock(song.length)));
      row.addEventListener('click', () => {
        if (song.id !== current()?.id) playNow(song); // to hear it before it is chosen
        else toggle();
      });
      return row;
    }),
  ];
}
function takeSuggestion(song) {
  const list = playlistOf(shownList);
  if (!isOwn(list)) return;
  keepSong(list, song);
  if (list.songs.length === 1 || list.songs.length % 5 === 0) askForPool(list);
}

;
// Songs the listener doesn't want to be offered again. Kept only here, and nothing is sent.
// They can still be searched for and played on purpose.

const TIRED = 3; // so many songs of one artist, and the artist is offered less
let badSigns = null; // of all of them; made again when the list changes
const artistOf = (song) => plainText(names(song).artist);
const signsOfDisliked = () => (badSigns ??= saved.disliked.map(signsOf));
const isDisliked = (song) => Boolean(song) && saved.disliked.some(({ id }) => id === song.id);
// The same song in another video too: the clip, the words, a concert
function isUnwanted(song) {
  if (isDisliked(song)) return true;
  const signs = signsOf(song);
  return signsOfDisliked().some((other) => isSameSong(signs, other));
}
function isTiredOf(artist) {
  const count = (songs) => songs.filter((song) => artistOf(song) === artist).length;
  const bad = count(saved.disliked);
  return bad >= TIRED && bad > count(saved.liked);
}
// What may be offered. Of an artist one is tired of, only one song in each list.
function wanted(songs) {
  if (!saved.disliked.length) return songs;
  const seen = new Set();
  const tired = new Map();
  return songs.filter((song) => {
    if (isUnwanted(song)) return false;
    const artist = artistOf(song);
    if (!tired.has(artist)) tired.set(artist, isTiredOf(artist));
    return !tired.get(artist) || (!seen.has(artist) && seen.add(artist));
  });
}
function saveDisliked(disliked, changes = {}) {
  badSigns = null;
  save({ disliked: disliked.slice(0, 500), ...changes });
  showLike();
}

function dislike() {
  const song = slim(current());
  if (isDisliked(song)) return restoreSong(song);
  const before = { disliked: saved.disliked, liked: saved.liked, queue: [...queue], index, time: state.time };
  const { track, artist } = names(song);
  const wasTired = isTiredOf(artistOf(song));
  saveDisliked([song, ...saved.disliked], { liked: saved.liked.filter(({ id }) => id !== song.id), places: saved.places.filter(({ id }) => id !== song.id) });

  // What was asked for by hand stays, whatever it is.
  const next = upcoming();
  const fine = new Set(wanted(next.filter((one) => !isMine(one))));
  queue = [...queue.slice(0, index + 1), ...next.filter((one) => isMine(one) || fine.has(one))];
  for (const card of document.querySelectorAll('#rows .card')) if (card.song && isUnwanted(card.song)) card.remove();
  if (origin.view === 'search' && isIdeas()) origin.isOld = true;
  if (queue[index + 1]) playAt(index + 1);
  else {
    queueChanged();
    if (state.isPlaying) toggle();
  }
  const text = !wasTired && isTiredOf(artistOf(song)) ? t(song.video ? 'נציע פחות סרטונים של {0}' : 'נציע פחות שירים של {0}', artist) : t('לא נציע יותר את {0}', track);
  toast(text, t('ביטול'), () => {
    saveDisliked(before.disliked, { liked: before.liked });
    ({ queue } = before);
    playAt(before.index, before.time);
  }, 8000);
}
function restoreSong(song) {
  const before = saved.disliked;
  saveDisliked(before.filter(({ id }) => id !== song.id));
  toast(t('{0} חזר להמלצות', names(song).track), t('ביטול'), () => {
    saveDisliked(before);
    drawPlaylists();
  });
  drawPlaylists();
}

// Their list stands among the playlists, once there is something in it.
const DISLIKED = 'disliked';
const dislikedList = () => (saved.disliked.length ? { id: DISLIKED, name: t('לא אהבתי'), songs: saved.disliked, at: Date.now() } : undefined);

;
// The home of the room: everything there is to play, in rows. One large picture shows the
// song that is pointed at.

const HOUR = 60 * 60_000;
const LONG = 8 * 60; // from here on, a video is something to go on with later
const ROWS = [
  { key: 'continue', isContinue: true, title: () => t('להמשיך מאיפה שעצרת'), songs: () => unfinished(false), least: 1 },
  { key: 'you', title: () => t('בשבילך'), songs: () => (saved.ideas.key ? wanted(saved.ideas.songs) : []) },
  { key: 'hot', title: () => t('חם בישראל עכשיו'), ask: { kind: 'list', id: 'VLPL4fGSI1pDJn40HnUeplGxSQCiEo6X49co' }, hours: 8 },
  { key: 'new', title: () => t('חדש מהאמנים שלך'), ask: askForNew, hours: 20 },
  { key: 'because', title: () => t('כי שמעת את {0}', names(lastHeard()).track), ask: () => lastHeard() && { kind: 'mix', id: lastHeard().id }, about: () => lastHeard()?.id, hours: 48 },
  { key: 'forgotten', title: () => t('אהבת, ומזמן לא שמעת'), songs: forgotten },
  { key: 'mizrahi', genre: 'מזרחית', ask: { kind: 'mix', id: ['2epkZXzWpGU', 'kJSfgWW0wdc'] } },
  { key: 'rap', genre: 'ראפ ישראלי', ask: { kind: 'mix', id: ['eDfcyn5jLII', 'yUr_PlWs0RA', 'nFjDqwtXdKw'] } },
  { key: 'pop', genre: 'פופ', ask: { kind: 'clips', id: 'ggMPOg1uX1BmNzc2V2p0YXJ5' } },
  { key: 'calm', genre: 'ישראלי רגוע', ask: { kind: 'mix', id: ['z27MZP_4P_U', 'K1qMN8qiCbQ', 'nI8n20UpaBY'] } },
  { key: 'rock', genre: 'רוק', ask: { kind: 'clips', id: 'ggMPOg1uXzJKTm5jUEZ5Uzlu' } },
  { key: 'hiphop', genre: 'היפ הופ', ask: { kind: 'clips', id: 'ggMPOg1uX2E4aVJuU05GOVQ0' } },
  { key: 'dance', genre: 'דאנס', ask: { kind: 'list', id: 'VLRDCLAK5uy_nfs_t4FUu00E5ED6lveEBBX1VMYe1mFjk' } },
  { key: 'soul', genre: 'R&B וסול', ask: { kind: 'clips', id: 'ggMPOg1uX2JxQ2hxc2J5UFhR' } },
  { key: 'latin', genre: 'לטיני', ask: { kind: 'clips', id: 'ggMPOg1uX29wWTRjMHV1dWN5' } },
  { key: 'kpop', genre: 'קיי־פופ', ask: { kind: 'clips', id: 'ggMPOg1uX0JrbjBDOFFPSzJW' } },
  { key: 'party', genre: 'מסיבה', ask: { kind: 'mood', id: 'ggMPOg1uX2w1aW1CRDFTSUNo' } },
  { key: 'workout', genre: 'אימון', ask: { kind: 'mood', id: 'ggMPOg1uXzIxYkNac21YZ2Z0' } },
  { key: 'decade', genre: 'ישראלי של פעם', ask: { kind: 'list', id: 'VLRDCLAK5uy_mH-UJRfzXBya2gaq6Gm467GcPcFqcGQfU' } },
];
const titleOf = (row) => (row.genre ? t(row.genre) : row.title());

// --- Rows that are known here ---

// Where each long video was left. Songs always start from the beginning.
function rememberPlace() {
  const { time, length } = state;
  const song = current();
  if (isOnAir() || length < (song.video ? 4 * 60 : LONG) || !state.isReady) return;
  const others = saved.places.filter(({ id }) => id !== song.id);
  const isOver = time > length - Math.max(30, length * 0.03);
  save({ places: time < 30 || isOver ? others : [{ ...slim(song), length, time }, ...others].slice(0, 20) });
}
const placeOf = (id) => saved.places.find((place) => place.id === id)?.time ?? 0;
const isResting = () => !isStarted || classList.contains('undocked'); // nothing plays, and nothing is seen
function unfinished(isVideos) {
  const isOurs = ({ video }) => Boolean(video) === isVideos;
  const last = isResting() && current() && isOurs(current()) && { ...slim(current()), time: saved.time };
  return [...(last ? [last] : []), ...saved.places.filter((place) => place.id !== current()?.id && isOurs(place))];
}
function forgotten() {
  const lately = new Set(saved.recent.slice(0, 25).map(({ id }) => id));
  const songs = saved.liked.filter(({ id, video }) => !video && !lately.has(id));
  return songs.length < 4 ? [] : songs.reverse();
}
const lastHeard = () => saved.recent.find((song) => !song.video && saved.heard[song.id] && song.length < LONG && !isUnwanted(song));
function askForNew() {
  const artists = [...new Set([...seeds(), ...wanted(saved.recent.slice(0, 12))].filter((song) => !song.video && !isTiredOf(artistOf(song))).map((song) => names(song).artist))].slice(0, 5);
  return artists.length ? { kind: 'new', artists } : null;
}

// --- Rows that YouTube has ---

const kept = JSON.parse(localStorage.getItem('home') ?? '{}'); // row -> { at, about, songs }
const askedRows = new Map(); // row -> when
let keepTimer;
function askForRow(row) {
  const ask = typeof row.ask === 'function' ? row.ask() : row.ask;
  if (!ask) return fillRow(row, []);
  if (Date.now() - (askedRows.get(row.key) ?? 0) < 20_000) return;
  askedRows.set(row.key, Date.now());
  const day = Math.floor(Date.now() / (24 * HOUR));
  order('row', { key: row.key, lang: lang(), ...ask, id: Array.isArray(ask.id) ? ask.id[day % ask.id.length] : ask.id });
}
// What a row is about: when that changes, the old songs don't fit any more.
const aboutOf = ({ about }) => about?.() ?? '';
function takeRow(answer) {
  // What comes from YouTube comes at any moment. On a TV it waits until the remote rests.
  // A row that is on the screen doesn't wait: whoever goes on pressing would never see it.
  const isInSight = IS_TV && view === 'home' && (!document.querySelector('#rows .card') || (rowPlace(answer.key)?.offsetTop ?? Infinity) - rowsAt < innerHeight / 2);
  if (IS_TV && performance.now() - keyAt < 300 && !isInSight) return atRest(() => takeRow(answer));
  const { key, songs } = answer;
  const row = everyRow().find((one) => one.key === key);
  askedRows.delete(key);
  if (songs) {
    const good = songs.filter(({ id, title, length }) => id && title && (row.isVideos || (length > 75 && length < 900)));
    // Not the same first songs every day
    const from = row.genre && !row.isVideos && good.length > 30 ? (Math.floor(Date.now() / (24 * HOUR)) * 11) % good.length : 0;
    kept[key] = { at: Date.now(), about: aboutOf(row), songs: [...good.slice(from), ...good.slice(0, from)].slice(0, row.isMixed ? 60 : 30).map(slim) };
    clearTimeout(keepTimer);
    keepTimer = setTimeout(() => (IS_TV ? atRest : (run) => run())(() => localStorage.setItem('home', JSON.stringify(kept))), IS_TV ? 3000 : 0); // several rows come together
  }
  const place = rowPlace(key);
  if (place?.classList.contains('empty-row')) songs ? fillRow(row, row.isMixed ? mixed(kept[key].songs) : kept[key].songs) : place.classList.add('failed');
  showOffline();
}
const rowPlace = (key) => document.querySelector(`#rows section[data-key="${key}"]`);
function showOffline() {
  const isAlone = !byId('rows').querySelector('.card') && Boolean(byId('rows').querySelector('.failed'));
  classList.toggle('nothing', isAlone);
}

// --- Showing them ---

// Never two rows in one frame
const near = [];
function makeNext() {
  if (IS_TV && view !== 'home') return; // goes on when the home is seen again
  const row = everyRow().find(({ key }) => key === near[0]);
  if (row && !rowPlace(row.key)?.querySelector('li')) makeRow(row);
  near.shift();
  if (near.length) nextRow(makeNext);
}
// On a TV only after the last move has come to rest: a row glides for a quarter of a second.
let keyAt = 0;
let pointerMovedAt = -Infinity; // the pointer of the TV (tv/remote.js). A hand never holds it quite still, so it is waited for only so long
function atRest(run, since = performance.now()) {
  setTimeout(() => {
    const now = performance.now();
    if (now - keyAt < 450 || (now - pointerMovedAt < 250 && now - since < 2500)) atRest(run, since);
    else requestIdleCallback(run, { timeout: 800 });
  }, 150);
}
const nextRow = (run) => (IS_TV ? atRest(run) : requestAnimationFrame(run));
// A row is made only when it comes near, so the home opens at once and scrolls lightly.
const seen = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    near.push(target.dataset.key);
    if (near.length === 1) nextRow(makeNext);
  }
}, { rootMargin: '700px 0px' });

// On a TV the home stays as it was made for a while, and only what was heard last is new.
let homeMadeAt = 0;
let isUntouched = true;
function showHomeAgain() {
  if (near.length) nextRow(makeNext);
  if (Date.now() - homeMadeAt > 40 * 60_000 || !document.querySelector('#rows .card')) return showHome();
  const row = rowsOfShelf()[0]; // where one stopped
  const songs = row.songs();
  const place = rowPlace(row.key);
  const shown = place?.querySelector('ul').songs ?? [];
  if (songs.slice(0, MOST_IN_ROW).map(({ id }) => id).join() === shown.map(({ id }) => id).join()) return;
  if (place && songs.length) return fillRow(row, songs);
  if (place) return place.remove();
  if (!songs.length) return;
  // It gets its place above the others, which stay as they are.
  const section = h('section', { 'data-key': row.key, className: 'empty-row' }, h('h2', {}, titleOf(row)), h('ul'));
  byId('rows').prepend(section);
  fillRow(row, songs);
  if (pointed.row || rowsAt) pointed.row++;
  if (rowsAt) moveRows(rowsAt + section.offsetHeight + 12, true);
}
function showHome() {
  homeMadeAt = Date.now();
  isUntouched = true;
  seen.disconnect();
  near.length = 0;
  classList.remove('nothing');
  pointed = { row: 0, card: 0 };
  moveRows(0, true);
  byId('rows').replaceChildren(...rowsOfShelf().map((row) => h('section', { 'data-key': row.key, className: 'empty-row' })));
  rowPlace(rowsOfShelf().find(({ genre }) => genre).key).before(genres());
  let made = 0;
  for (const row of rowsOfShelf()) {
    if (row.songs ? row.songs().length < (row.least ?? 4) : typeof row.ask === 'function' && !row.ask()) {
      rowPlace(row.key).remove();
      continue;
    }
    rowPlace(row.key).append(h('h2', {}, titleOf(row)), h('ul'));
    if (made++ < 3) makeRow(row);
    else if (!IS_TV) seen.observe(rowPlace(row.key));
  }
  point(0, 0, true);
  askForIdeas();
}
function makeRow(row) {
  if (row.songs) return fillRow(row, row.songs());
  const { at = 0, about = '', songs = [] } = kept[row.key] ?? {};
  const isSame = about === aboutOf(row);
  const fits = songs.length > 0 && (isSame || row.isLasting);
  if (fits) fillRow(row, row.isMixed ? mixed(songs) : songs);
  else rowPlace(row.key)?.querySelector('ul').replaceChildren(...Array.from({ length: 8 }, () => h('li', { className: 'ghost' }, h('i'))));
  // An old row is still shown. The new one is there the next time.
  if (!isSame || !fits || Date.now() - at > (row.hours ?? 24) * HOUR) askForRow(row);
}
function genres() {
  const place = h('section', { className: 'genres' }, h('h2', {}, t(homeSide === 'videos' ? 'לפי נושא' : 'לפי ז׳אנר')));
  const list = h('div', {});
  for (const row of rowsOfShelf().filter(({ genre }) => genre)) {
    const button = h('button', { type: 'button' }, titleOf(row));
    button.addEventListener('click', () => {
      const to = rowPlace(row.key);
      if (to && !to.querySelector('li')) makeRow(row); // not made yet
      if (to) moveRows(to.offsetTop - 10);
      if (to && IS_TV) makeAhead(to);
    });
    list.append(button);
  }
  place.append(list);
  return place;
}

const MOST_IN_ROW = IS_TV ? 12 : 20;
// On a TV a row that is not in sight yet is made in small pieces, so a press is never kept waiting.
const PIECE = 2;
function fillRow(row, songs) {
  if (row.ask) songs = wanted(songs);
  const place = rowPlace(row.key);
  if (!place) return;
  if (songs.length < (row.least ?? 4)) return place.remove();
  // What another row shows already is not shown again, as long as enough is left.
  const shown = new Set([...document.querySelectorAll('#rows ul')].flatMap(({ songs: own = [] }) => own.map(({ id }) => id)));
  const others = songs.filter(({ id }) => !shown.has(id));
  const list = (row.ask && others.length > 7 ? others : songs).slice(0, MOST_IN_ROW);
  const isSoon = place.offsetTop - rowsAt < innerHeight;
  let made = !IS_TV ? list.length : isSoon ? 7 : PIECE;
  const strip = h('ul', {}, ...list.slice(0, made).map((song, i) => card(row, song, i)));
  strip.songs = list;
  if (list.length > made) {
    strip.more = (all) => {
      const from = made;
      made = all ? list.length : from + PIECE;
      if (made >= list.length) strip.more = null;
      strip.append(...list.slice(from, made).map((song, i) => card(row, song, from + i)));
    };
    const goOn = () => {
      strip.more?.();
      if (strip.more) nextRow(goOn);
    };
    nextRow(goOn);
  }
  const playAll = h('button', { type: 'button', className: 'all', title: t('לנגן את כל השורה'), 'aria-label': t('לנגן את כל השורה') });
  playAll.selahHtml = drawing('<path class="solid" d="M8 5v14l11-7z" />');
  playAll.addEventListener('click', () => {
    playList(list);
    goTo('now');
  });
  place.classList.remove('empty-row', 'failed');
  place.replaceChildren(h('h2', {}, titleOf(row), ...(row.isContinue ? [] : [playAll])), strip, turner(strip, -1), turner(strip, 1));
  const update = () => {
    const far = Math.abs(strip.scrollLeft);
    place.classList.toggle('has-before', far > 4);
    place.classList.toggle('has-after', far < strip.scrollWidth - strip.clientWidth - 4);
  };
  strip.addEventListener('scroll', update, { passive: true });
  // To ask how wide it is would lay everything out at once.
  if (IS_TV) place.classList.toggle('has-after', list.length > 5);
  else requestAnimationFrame(update);
  // As long as nothing was pointed at, the large picture is the first one there is.
  const at = document.querySelector('#rows .card.at');
  // On a TV the one that came first may stand below the screen, and the arrows are there already. Then they come up too.
  const isBelow = () => IS_TV && keyAt > pointerMovedAt && at.closest('section').offsetTop - rowsAt > 100;
  if (!hero || !at || ((isUntouched || isBelow()) && place.compareDocumentPosition(at) & Node.DOCUMENT_POSITION_FOLLOWING)) point(0, 0, true);
}
function turner(strip, way) {
  const button = h('button', { type: 'button', className: way > 0 ? 'turn after' : 'turn before', 'aria-label': t(way > 0 ? 'עוד שירים' : 'חזרה בשורה'), tabIndex: -1 });
  button.selahHtml = drawing('<path d="M14.500 6l-6 6 6 6" />');
  button.addEventListener('click', () => IS_TV ? moveStrip(strip, (strip.first ?? 0) + (way > 0 ? 7 : -3)) : strip.scrollBy({ left: strip.clientWidth * 0.8 * way * (isEnglish ? 1 : -1), behavior: 'smooth' }));
  return button;
}
function card(row, song, i) {
  const image = h('img', { crossOrigin: 'anonymous', alt: '', draggable: false, decoding: 'async', loading: i < 8 ? 'eager' : 'lazy', src: `https://i.ytimg.com/vi/${song.id}/mqdefault.jpg` });
  const element = h('li', { className: 'card', 'data-id': song.id }, h('i', {}, image), songText(names(song)));
  if (song.isLive) element.append(onAirSign(song));
  else if (row.isVideos && !row.isContinue) element.append(h('small', {}, clock(song.length)));
  if (row.isContinue) {
    element.classList.add('half');
    element.append(h('em', { style: `--done: ${(song.time / song.length) * 100}%` }));
    if (timeLeft(song)) element.append(h('small', {}, timeLeft(song)));
  }
  element.song = song;
  element.addEventListener('pointerenter', ({ clientX, clientY }) => {
    clearTimeout(pointTimer);
    if (!element.querySelector('.extras')) element.append(extras(song, ['next', 'add', 'keep'], true)); // only where they are needed
    // The arrows move the rows under a mouse that stands still. That is not pointing.
    if (`${clientX},${clientY}` === mouseAtKey) return;
    mouseAtKey = '';
    // Not every card on the way, and none while the rows run under the mouse
    const wait = () => {
      const rest = 150 - (performance.now() - movedAt);
      if (rest > 0) pointTimer = setTimeout(wait, rest);
      else if (element.isConnected) {
        isUntouched = false;
        pointTo(element);
      }
    };
    pointTimer = setTimeout(wait, 110);
  });
  element.addEventListener('pointerleave', () => clearTimeout(pointTimer));
  element.addEventListener('click', () => playFromHome(song));
  return element;
}
function playFromHome(song) {
  if (IS_TV && song.id === current()?.id) state.isPlaying && isStarted || toggle(); // it plays on behind the home
  else if (isResting() && song.id === current()?.id) toggle();
  else playNow(song);
  goTo('now');
}

// The small window can be put anywhere. Near its own corner it goes back into it, and then
// the lists make room for it again.
let wasDockMoved = false; // the click at the end of a move is not a click
function placeDock() {
  const place = saved.dockPlace;
  classList.toggle('moved', Boolean(place));
  if (!place) return;
  document.body.style.setProperty('--dock-x', place.x);
  document.body.style.setProperty('--dock-y', place.y);
}
function canMoveDock() {
  const dock = byId('dock');
  placeDock();
  dock.addEventListener('pointerdown', (down) => {
    if (down.button || !classList.contains('floating') || down.target.closest('.leave, .shift, .turns, #way')) return;
    const from = dock.getBoundingClientRect();
    const before = saved.dockPlace;
    let isHeld = false;
    const move = ({ clientX, clientY }) => {
      if (!isHeld && Math.hypot(clientX - down.clientX, clientY - down.clientY) < 6) return;
      if (!isHeld) {
        isHeld = true;
        classList.add('carrying');
        know('dock');
      }
      const [wide, high] = [innerWidth - from.width - 48, innerHeight - from.height - 88];
      let x = Math.max(0, Math.min(1, (from.left + clientX - down.clientX - 24) / wide));
      let y = Math.max(0, Math.min(1, (innerHeight - from.bottom - (clientY - down.clientY) - 22) / high));
      // The edges pull a little.
      if (x * wide < 26) x = 0;
      if ((1 - x) * wide < 26) x = 1;
      if (y * high < 26) y = 0;
      if ((1 - y) * high < 26) y = 1;
      const isHome = y === 0 && x === (isEnglish ? 1 : 0);
      saved.dockPlace = isHome ? null : { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
      placeDock();
    };
    const drop = (event) => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', drop);
      document.removeEventListener('pointercancel', drop);
      if (!isHeld) return;
      classList.remove('carrying');
      if (event.type === 'pointercancel') saved.dockPlace = before;
      placeDock();
      save({});
      wasDockMoved = true;
      setTimeout(() => (wasDockMoved = false));
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', drop);
    document.addEventListener('pointercancel', drop);
  });
}

// What plays is shown at the foot of the lists, or as a card that floats. The listener chooses.
function swapDock() {
  classList.toggle('floating', !classList.contains('floating'));
  save({ isFloating: classList.contains('floating') });
  nameSwap();
  showWay(state.time, state.length || current()?.length || 0);
}
function nameSwap() {
  const button = document.querySelector('#dock .shift');
  button.title = t(classList.contains('floating') ? 'להחזיר לפס למטה' : 'לפתוח כחלון צף');
  button.setAttribute('aria-label', button.title);
}

// It is closed: the song stops, and waits in the first row of the home.
function closeDock() {
  if (state.isPlaying) toggle();
  save({ time: state.time });
  classList.remove('leaving');
  classList.add('undocked');
  if (view === 'home' && (IS_TV ? rowsAt : byId('rows').scrollTop) < 60) showHome();
}

// On a TV nothing scrolls. The rows, and the cards in a row, are moved as they are, which the
// graphics chip does alone, and a row moves by whole cards (tv/tv.css says how long it takes).
let rowsAt = 0;
function moveRows(top, isAtOnce) {
  if (!IS_TV) return byId('rows').scrollTo({ top, behavior: isAtOnce ? 'instant' : 'smooth' });
  rowsAt = Math.max(0, top);
  byId('rows').style.transform = `translateY(${-rowsAt}px)`;
}
// The next three rows are ready before one comes to them. More would only be carried along.
function makeAhead(section) {
  for (let next = section.nextElementSibling, left = 3; next && left; next = next.nextElementSibling) {
    if (!next.dataset.key) continue;
    left--;
    if (next.querySelector('li') || near.includes(next.dataset.key) || next.classList.contains('failed')) continue;
    near.push(next.dataset.key);
    if (near.length === 1) nextRow(makeNext);
  }
}
function moveStrip(strip, to) {
  if (to >= strip.children.length) strip.more?.(true);
  else if (strip.more && to >= strip.children.length - 5) requestAnimationFrame(() => strip.more?.()); // before one comes to them
  const cards = strip.children;
  const step = cards[0].offsetWidth + 6;
  const fits = Math.max(1, Math.floor((innerWidth * 0.9 + 6) / step));
  const { first = 0 } = strip;
  const next = Math.max(0, Math.min(cards.length - fits, to < first ? to : to >= first + fits ? to - fits + 1 : first));
  if (next === first) return;
  strip.first = next;
  strip.style.transform = `translateX(${(isEnglish ? -1 : 1) * next * step}px)`;
  const { classList: place } = strip.parentElement;
  place.toggle('has-before', next > 0);
  place.toggle('has-after', next < cards.length - fits);
}

// --- The one that is pointed at, by the mouse or by the arrows ---

let pointed = { row: 0, card: 0 };
let pointTimer;
let movedAt = 0; // when the rows were scrolled last
let mouse = '';
let mouseAtKey = ''; // where it stood when an arrow was pressed
document.addEventListener('pointermove', ({ clientX, clientY, target }) => {
  mouse = `${clientX},${clientY}`;
  if (!mouseAtKey || mouse === mouseAtKey) return;
  mouseAtKey = '';
  const card = target.closest?.('.card');
  if (card) pointTo(card);
});
window.addEventListener('online', () => classList.contains('nothing') && showHome());
let hero = null; // the song in the large picture
let heroTimer;
let showLater = null;
const cardRows = () => [...document.querySelectorAll('#rows section')].map((row) => [...row.querySelectorAll('.card')]).filter(({ length }) => length);
function pointTo(element) {
  const rows = cardRows();
  const row = rows.findIndex((cards) => cards.includes(element));
  pointed = { row, card: rows[row].indexOf(element) };
  for (const one of document.querySelectorAll('#rows .card.at')) one.classList.remove('at');
  element.classList.add('at');
  // On a TV the large picture comes when one stops, and not for every card on the way.
  clearTimeout(heroTimer);
  showLater = () => {
    showLater = null;
    clearTimeout(heroTimer);
    showHero(element.song, element.closest('section').querySelector('h2').firstChild.textContent);
  };
  if (IS_TV && hero) {
    heroTimer = setTimeout(() => {
      showLater?.();
    }, 320);
  }
  else showLater();
}
function point(row, at, isQuiet) {
  let rows = cardRows();
  const aimed = rows[row]?.[0].parentElement;
  if (aimed?.more && at >= rows[row].length) {
    aimed.more(true);
    rows = cardRows();
  }
  byId('hero').hidden = !rows.length;
  if (!rows.length) return (hero = null);
  row = Math.max(0, Math.min(rows.length - 1, row));
  const element = rows[row][Math.max(0, Math.min(rows[row].length - 1, at))];
  pointTo(element);
  if (isQuiet) return;
  // The row comes up to the picture, and the song into sight.
  const section = element.closest('section');
  moveRows(row ? section.offsetTop - 8 : 0);
  if (IS_TV) makeAhead(section);
  const strip = element.parentElement;
  if (IS_TV) return moveStrip(strip, pointed.card);
  const [mine, all] = [element.getBoundingClientRect(), strip.getBoundingClientRect()];
  const room = 70; // so the next one is seen too
  const by = mine.left < all.left + room ? mine.left - all.left - room : mine.right > all.right - room ? mine.right - all.right + room : 0;
  strip.scrollBy({ left: by, behavior: 'smooth' });
}
function homeKey(key) {
  isUntouched = false;
  keyAt = performance.now();
  mouseAtKey = mouse;
  clearTimeout(pointTimer);
  const next = isEnglish ? 'ArrowRight' : 'ArrowLeft';
  if (key === 'Enter') {
    showLater?.();
    if (hero) playFromHome(hero);
  }
  else if (key === 'ArrowDown') {
    // One came to it before it was made
    if (IS_TV && near.length && pointed.row === cardRows().length - 1) {
      const next = near.shift();
      makeRow(everyRow().find((row) => row.key === next));
    }
    point(pointed.row + 1, 0);
  }
  else if (key === 'ArrowUp') point(pointed.row - 1, 0);
  else point(pointed.row, pointed.card + (key === next ? 1 : -1));
}

// On a TV a song takes long to open. The one somebody rests on is brought before it is chosen.
let readyTimer;
function makeReady({ id }) {
  clearTimeout(readyTimer);
  setTimeout(() => hero?.id === id && saved.skipping && partsOf(id), 150); // whether its music begins later
  readyTimer = setTimeout(() => {
    if (hero?.id !== id || view !== 'home') return;
    if (byId('splash')) return makeReady({ id }); // the opening comes first
    partsOf(id);
    atRest(() => prepareLight(id));
    // The large pictures of its neighbours, so they are there when one goes on
    const at = document.querySelector('#rows .card.at');
    const below = cardRows()[pointed.row + 1]?.[0];
    for (const next of [at?.nextElementSibling, at?.previousElementSibling, below]) if (next?.song) cover(next.song.id);
    if (id !== current()?.id) prepare(id); // once the remote rests (whenLeftAlone in ui/app.js)
  }, 700);
}
// Only what is different is written: every new text is laid out again.
function write(place, text) {
  if (place.textContent === text) return;
  if (text && place.firstChild) place.firstChild.data = text;
  else place.textContent = text;
}
const timeLeft = ({ time, length, video }) => (time && (video || length >= LONG) ? t('נשארו {0} דק׳', Math.max(1, Math.round((length - time) / 60))) : '');
function showHero(song, label) {
  const { track, artist } = names(song);
  write(byId('hero-label'), [label, timeLeft(song)].filter(Boolean).join(' · '));
  write(byId('hero-play').lastChild, t(song.time ? 'להמשיך' : 'נגן'));
  if (hero?.id === song.id) return (hero = song);
  shapeOf(song.id);
  hero = song;
  if (IS_TV) makeReady(song);
  byId('hero').classList.toggle('long', Boolean(song.video) || track.length > 40);
  write(byId('hero-title'), track);
  write(byId('hero-artist'), artist);
  // On a TV the buttons stay, and are always for the song that is seen.
  const buttons = byId('hero-extras');
  if (!IS_TV) buttons.replaceChildren(extras(song, ['next', 'add', 'keep'], true));
  else if (buttons.lang !== saved.language) {
    buttons.lang = saved.language;
    buttons.replaceChildren(extras(() => hero, ['next', 'add', 'keep'], true));
  }
  const text = byId('hero-text');
  if (!IS_TV) {
    text.classList.remove('swap');
    void text.offsetWidth;
    text.classList.add('swap');
  }
  const image = cover(song.id);
  image.addEventListener('load', () => {
    if (hero?.id !== song.id || image.naturalWidth <= 120) return;
    for (const old of byId('hero-picture').querySelectorAll('.on')) {
      if (!IS_TV) old.classList.remove('on'); // on a TV it stays until the new one covers it
      setTimeout(() => old.remove(), IS_TV ? 400 : 700);
    }
    byId('hero-picture').append(image);
    if (IS_TV) image.animate([{ opacity: 0 }, { opacity: 1 }], 350); // without laying out the page for it
    else void image.offsetWidth;
    image.classList.add('on');
    classList.add('pictured');
  });
}

;
// The other half of the home: not songs but videos. What there is to watch comes from searches of
// YouTube by date and by views, and what fits the viewer from the videos that YouTube itself puts next
// to the ones that were really watched. Which those are is known only here.

// From here and from abroad: what is searched for in Hebrew, and what in English.
const TOPICS = [
  { key: 'v-standup', genre: 'סטנדאפ', here: ['סטנדאפ', 'קומדי בר'], abroad: ['stand up comedy special', 'crowd work comedian'] },
  { key: 'v-live', genre: 'הופעות', here: ['הופעה חיה מלאה', 'לייב בקיסריה', 'הופעה היכל מנורה'], abroad: ['full concert live', 'tiny desk concert'], within: 'year' },
  { key: 'v-podcast', genre: 'פודקאסטים', here: ['פודקאסט פרק', 'פודקאסט ישראלי'], abroad: ['podcast full episode', 'diary of a ceo podcast'] },
  { key: 'v-shows', genre: 'סדרות ותוכניות', here: ['כאן 11 פרק מלא', 'תוכנית טלוויזיה פרק'], abroad: ['late night show interview', 'hot ones'] },
  { key: 'v-football', genre: 'כדורגל', here: ['תקציר ליגת העל כדורגל', 'תקציר ליגת האלופות'], abroad: ['champions league highlights', 'premier league highlights'] },
  { key: 'v-docu', genre: 'דוקו', here: ['סרט תיעודי', 'כתבת תחקיר זמן אמת'], abroad: ['documentary full', 'nature documentary'], within: 'year' },
  { key: 'v-food', genre: 'אוכל', here: ['מתכון שף', 'ביקורת מסעדה טעימות', 'אוכל רחוב בישראל'], abroad: ['street food tour', 'chef cooking'] },
  { key: 'v-travel', genre: 'טיולים', here: ['וולוג טיול בחו״ל', 'מטיילים בעולם פרק', 'טיול בישראל'], abroad: ['travel vlog', 'extreme travel'] },
  { key: 'v-tech', genre: 'טכנולוגיה', here: ['סקירה טלפון חדש', 'טכנולוגיה בעברית', 'בינה מלאכותית הסבר'], abroad: ['tech review', 'gadgets'] },
  { key: 'v-games', genre: 'גיימינג', here: ['גיימינג בעברית', 'מיינקראפט', 'GTA בעברית'], abroad: ['gameplay', 'rocket league'] },
  { key: 'v-cars', genre: 'רכב', here: ['מבחן רכב', 'נהיגה ראשונה רכב חדש'], abroad: ['supercar review', 'car drag race'] },
  { key: 'v-know', genre: 'ידע ומדע', here: ['מדע מוסבר בעברית', 'היסטוריה מוסבר'], abroad: ['science explained', 'veritasium'], within: 'year' },
];
const textsOf = ({ here, abroad }) => (isEnglish ? { texts: abroad } : { texts: here, abroad });
const anyOf = (list) => list[Math.floor(Math.random() * list.length)];
const inAnyOrder = (list) => list.map((one) => [Math.random(), one]).sort(([x], [y]) => x - y).map(([, one]) => one);
// One search of each kind, half of them here and half abroad, others every time
function askForMixed() {
  const topics = inAnyOrder(TOPICS);
  const half = isEnglish ? 0 : 6;
  return { kind: 'videos', texts: topics.slice(0, half).map(({ here }) => anyOf(here)), abroad: topics.slice(half).map(({ abroad }) => anyOf(abroad)), within: 'month', isMixed: true };
}
// A little of everything: another choice each time the home is made. The more was watched, the more of
// it comes from what fits.
function mixed(songs) {
  const seen = new Set([...seenVideos(), ...saved.recent.slice(0, 12).map(({ id }) => id)]);
  const channels = new Set();
  const fresh = (list = []) => inAnyOrder(wanted(list)).filter(({ id, author }) => !seen.has(id) && !channels.has(author) && seen.add(id) && channels.add(author));
  const forYou = fresh(kept['v-you']?.songs).slice(0, Math.min(8, videoSeeds().length * 2));
  const onAir = fresh(kept['v-now']?.songs?.slice(0, 8)).slice(0, 2); // what is on the air is a part of everything
  const others = fresh([...songs, ...TOPICS.flatMap(({ key }) => kept[key]?.songs.slice(0, 8) ?? [])]);
  return inAnyOrder([...forYou, ...onAir, ...others.slice(0, MOST_IN_ROW - forYou.length - onAir.length)]);
}
const ON_AIR = { here: ['חדשות שידור חי', 'שידור חי ישראל', 'רדיו מוזיקה ישראלית שידור חי', 'משחק שידור חי'], abroad: ['live news', 'lofi radio live', 'live music radio 24/7', 'live concert', 'space live nasa'] };
const VIDEO_ROWS = [
  { key: 'v-continue', isContinue: true, title: () => t('להמשיך לצפות'), songs: () => unfinished(true), least: 1 },
  { key: 'v-mix', isMixed: true, title: () => t('קצת מהכול'), ask: askForMixed, hours: 2 },
  { key: 'v-you', title: () => t('בשבילך'), ask: () => likeThese(videoSeeds()), about: () => videoSeeds().map(({ id }) => id).sort().join(), isLasting: true, hours: 6 },
  { key: 'v-now', title: () => t('חי עכשיו'), ask: () => ({ kind: 'onAir', texts: isEnglish ? [] : ON_AIR.here, abroad: ON_AIR.abroad }), least: 3, hours: 0.4 },
  { key: 'v-hot', title: () => t('כולם צופים עכשיו'), ask: () => ({ kind: 'videos', ...textsOf({ here: ['פרק', 'סטנדאפ', 'ריאיון', 'כתבה', 'מצחיק'], abroad: ['official trailer', 'interview', 'highlights', 'challenge'] }), within: 'week', isHot: true }), hours: 5 },
  { key: 'v-because', title: () => t('כי צפית ב״{0}״', shortTitle(lastWatched())), ask: () => likeThese([lastWatched()].filter(Boolean)), about: () => lastWatched()?.id, hours: 48 },
  { key: 'v-new', title: () => t('חדש מהערוצים שלך'), ask: () => newFrom(videoSeeds()), about: () => channelsOf(videoSeeds()).join(), isLasting: true, hours: 12 },
  ...TOPICS.map(({ key, genre, within = 'month', ...topic }) => ({ key, genre, ask: () => ({ kind: 'videos', ...textsOf(topic), within }), hours: 18 })),
].map((row) => ({ ...row, isVideos: true }));

const lang = () => (isEnglish ? 'en' : 'iw');
const shortTitle = (video) => (video ? names(video).track.split(/\s+/).slice(0, 5).join(' ') : '');
const lastWatched = () => saved.recent.find((song) => song.video && saved.heard[song.id] && !isUnwanted(song));
const channelsOf = (videos) => [...new Set(videos.map(({ author }) => author))];
// What says most about the viewer: watched for long, lately, or liked. One of each channel.
function videoSeeds() {
  const isLiked = new Set(saved.liked.map(({ id }) => id));
  const place = new Map(saved.recent.map(({ id }, i) => [id, i]));
  const known = new Map([...saved.liked, ...saved.recent].filter((song) => song.video && !isUnwanted(song)).map((song) => [song.id, song]));
  const weight = ({ id }) => (saved.heard[id] ?? 0) + (isLiked.has(id) ? 3 : 0) + 4 / (1 + (place.get(id) ?? 60) / 5);
  const channels = new Set();
  return [...known.values()].filter(({ id }) => saved.heard[id] || isLiked.has(id)).sort((a, b) => weight(b) - weight(a))
    .filter(({ author }) => !channels.has(author) && channels.add(author)).slice(0, 5);
}
const likeThese = (videos) => (videos.length ? { kind: 'videosLike', ids: videos.map(({ id }) => id), seen: seenVideos() } : null);
const newFrom = (videos) => (videos.length ? { kind: 'videosNew', artists: channelsOf(videos.filter((video) => !isTiredOf(artistOf(video)))), seen: seenVideos() } : null);
const seenVideos = () => saved.recent.filter(({ video, id }) => video && saved.heard[id]).map(({ id }) => id);

// A video counts as watched only when a good part of it was seen: more than a glance.
const enoughOf = ({ video, length }) => (video ? Math.min(150, (length || 300) * 0.4) : 30);

// --- Two homes ---

let homeSide = JSON.parse(localStorage.getItem('room') ?? '{}').homeSide === 'videos' ? 'videos' : 'music';
const rowsOfShelf = () => (homeSide === 'videos' ? VIDEO_ROWS : ROWS);
const everyRow = () => [...ROWS, ...VIDEO_ROWS];
// On a TV the other home stays as it was left, so to go over is only to show it.
const homes = new Map();
function openShelf(next) {
  if (next === homeSide) return goTo('home');
  if (IS_TV) homes.set(homeSide, { rows: [...byId('rows').children], pointed, rowsAt, homeMadeAt, language: saved.language });
  homeSide = next;
  save({ homeSide });
  goTo('home', true);
  const was = homes.get(homeSide);
  const isFresh = was && was.language === saved.language && Date.now() - was.homeMadeAt < 40 * 60_000;
  if (!IS_TV) return showHome();
  const side = homeSide;
  requestAnimationFrame(() => setTimeout(() => {
    if (side !== homeSide) return;
    if (!isFresh) return showHome();
    near.length = 0;
    classList.remove('nothing');
    byId('rows').replaceChildren(...was.rows);
    ({ pointed, homeMadeAt } = was);
    moveRows(was.rowsAt, true);
    const at = document.querySelector('#rows .card.at');
    if (at) pointTo(at);
    showHomeAgain();
  }));
}

// Something plays that was found in a search. YouTube knows whether it is music.
function noteCategory({ category }) {
  const song = current();
  if (!category || song.video || category === 'Music' || song.isSorted) return;
  song.isSorted = true;
  song.video = true;
  save({ queue, recent: saved.recent.map((one) => (one.id === song.id ? { ...one, video: true } : one)) });
  showAround(song);
}

// --- On the air ---

// A broadcast has no length and no place in it: one is always at what happens now.
const isOnAir = () => Boolean(current()?.isLive || state.isLive);
const shortCount = (count) => (count >= 1e6 ? `${(count / 1e6).toFixed(1)}M` : count >= 1e3 ? `${(count / 1e3).toFixed(count < 1e4 ? 1 : 0)}K` : String(count));
const onAirSign = ({ viewers }) => h('small', { className: 'on-air' }, h('i', {}), t('חי'), ...(viewers ? [h('span', {}, shortCount(viewers))] : []));

;
// Which part of the screen a video really fills. What is black around it is no part of it, and is never
// shown. That is known before the video begins, also when it changes in the middle: many clips go from a
// wide picture to a square one and back. Words that are written on the black stay: then only the other
// side is cut, all along the video, so nothing jumps when they come and go.

// How a picture is cut, as parts of the whole: from above, from below, and from its sides
const WHOLE = { top: 0, low: 0, sides: 0 };
const inPercent = (part) => `${(part * 100).toFixed(2)}%`;
function setShape(element, { top = 0, low = 0, sides = 0 }) {
  const [t, l, s] = [top, low, sides].map((part) => (part > 0.012 ? part + 0.007 : 0)); // a little more, for the soft edge
  const sign = [t, l, s].map((part) => part.toFixed(4)).join(' ');
  if (element.shape === sign) return;
  element.shape = sign;
  const high = 1 / (1 - t - l);
  for (const [name, value] of [['--bars', inPercent(t)], ['--low', inPercent(l)], ['--sides', inPercent(s)], ['--high', high.toFixed(4)], ['--wide', (1 / (1 - 2 * s)).toFixed(4)]]) element.style.setProperty(name, value);
}

// --- Looking at one small picture of the video ---

// How far it is black from every side. null: all of it is dark, which tells nothing.
function edgesIn({ data, width }, wide, high, left = 0, top = 0, skip = 0) {
  const isDark = (x, y) => {
    const i = ((top + y) * width + left + x) * 4;
    return data[i] < 24 && data[i + 1] < 24 && data[i + 2] < 24;
  };
  const isRow = (y) => {
    for (let x = 2; x < wide - 1; x += 2) if (!isDark(x, y)) return false;
    return true;
  };
  // Words stand in the middle. Beside them a bar is black all the same.
  const isRowBesideWords = (y) => {
    for (let x = 2; x < wide * 0.13; x++) if (!isDark(x, y) || !isDark(wide - 1 - x, y)) return false;
    return true;
  };
  const isColumn = (x) => {
    for (let y = 2; y < high - 1; y += 2) if (!isDark(x, y)) return false;
    return true;
  };
  // In a sheet of many, the outermost lines have something of their neighbours.
  const count = (most, isBlack) => {
    let at = skip;
    while (at < most && isBlack(at)) at++;
    return at === skip ? 0 : at;
  };
  const above = count(high, isRow);
  if (above > high * 0.8) return null;
  const below = count(high, (y) => isRow(high - 1 - y));
  const sides = Math.min(count(wide / 2, isColumn), count(wide / 2, (x) => isColumn(wide - 1 - x)));
  const [aboveWords, belowWords] = [isRowBesideWords, (y) => isRowBesideWords(high - 1 - y)].map((isBlack) => count(high, isBlack));
  return { above: above / high, below: below / high, aboveWords: aboveWords / high, belowWords: belowWords / high, sides: sides / wide };
}

// --- From many pictures: the shapes that this video has ---

const isNear = (a, b, by = 0.016) => Math.abs(a - b) <= by;
// Sizes that come back, and not what is dark for once
function sizesOf(values, least, most, times) {
  const sizes = [];
  for (const value of values.filter((one) => one >= least && one <= most).sort((a, b) => a - b)) {
    const same = sizes.find((size) => isNear(size.value, value));
    if (same) Object.assign(same, { count: same.count + 1, value }); // the largest: a line that is half black counts
    else sizes.push({ value, count: 1 });
  }
  return sizes.filter(({ count }) => count >= times).map(({ value }) => value);
}
function shapesIn(edges) {
  const seen = edges.filter(Boolean);
  if (seen.length < 2) return null;
  const times = seen.length > 6 ? 2 : seen.length;
  let bars = sizesOf(seen.filter(({ above, below }) => isNear(above, below, 0.024)).map(({ above, below }) => Math.min(above, below)), 0.03, 0.3, seen.length > 6 ? 2 : 1);
  // Under words that are always there, the upper one is the same in all of them.
  if (!bars.length) bars = sizesOf(seen.filter(({ above, belowWords }) => isNear(above, belowWords, 0.024)).map(({ above }) => above), 0.045, 0.3, Math.ceil(seen.length * 0.6));
  const narrow = sizesOf(seen.map(({ sides }) => sides), 0.02, 0.37, times);
  const all = edges.map((one) => {
    if (!one) return null;
    const size = Math.max(0, ...bars.filter((bar) => one.above >= bar - 0.02 && one.below >= bar - 0.02));
    const withWords = size ? 0 : Math.max(0, ...bars.filter((bar) => (isNear(one.above, bar, 0.02) && one.belowWords >= bar - 0.02) || (isNear(one.below, bar, 0.02) && one.aboveWords >= bar - 0.02)));
    const sides = Math.max(0, ...narrow.filter((side) => one.sides >= side - 0.02));
    return { top: size || (isNear(one.above, withWords, 0.02) ? withWords : 0), low: size || (withWords && !isNear(one.above, withWords, 0.02) ? withWords : 0), sides, size: size || withWords };
  });
  // Words were seen on the black: that side stays whole wherever there are such bars.
  for (const bar of bars) {
    const those = all.filter((shape) => shape?.size === bar);
    for (const side of ['top', 'low']) if (those.some((shape) => !shape[side])) for (const shape of those) shape[side] = 0;
  }
  // A dark moment is as the one before it, and one picture alone between two that are the same is like them.
  const filled = all.map((shape, i) => shape ?? all.slice(0, i).findLast(Boolean) ?? all.find(Boolean));
  return filled.map((shape, i) => {
    const [before, after] = [filled[i - 1], filled[i + 1]];
    return before && after && isSame(before, after) ? before : shape;
  }).map(({ top, low, sides }) => ({ top, low, sides }));
}
const isSame = (a, b) => isNear(a.top, b.top) && isNear(a.low, b.low) && isNear(a.sides, b.sides);

async function pixelsOf(address) {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = address;
  await image.decode();
  const paint = new OffscreenCanvas(image.naturalWidth, image.naturalHeight).getContext('2d', { willReadFrequently: true });
  paint.drawImage(image, 0, 0);
  return paint.getImageData(0, 0, image.naturalWidth, image.naturalHeight);
}

// --- Before the video is chosen: three pictures that YouTube keeps out of each ---

const shapes = new Map(); // id -> promise, with "found" and "isDone"
function shapeOf(id) {
  if (!shapes.has(id)) {
    const load = async (i) => {
      const pixels = await pixelsOf(`https://i.ytimg.com/vi/${id}/mq${i}.jpg`);
      return pixels.width === 320 ? edgesIn(pixels, 320, 180) : null;
    };
    const asked = Promise.all([1, 2, 3].map((i) => load(i).catch(() => null))).then((all) => {
      const found = shapesIn(all);
      asked.isDone = true;
      if (!found) return WHOLE;
      asked.found = found.every((shape) => isSame(shape, found[0])) ? found[0] : WHOLE;
      return asked.found;
    });
    shapes.set(id, asked);
    if (shapes.size > 80) shapes.delete(shapes.keys().next().value);
  }
  return shapes.get(id);
}

// --- Once it is chosen: the pictures over its line, one for every few seconds ---

let board = { id: '' }; // { id, step, list: shapes, kinds, isMixed, isDone }
async function readBoard({ id, spec }) {
  if (id !== current()?.id || board.id === id) return;
  const mine = (board = { id });
  if (spec) await readSheets(mine, spec).catch(() => {});
  if (mine !== board) return;
  mine.isDone = true;
  if (!IS_TV) order('edges', { isOn: Boolean(mine.isMixed) });
  showState();
}
async function readSheets(mine, spec) {
  const [base, ...levels] = spec.split('|');
  const level = levels.map((text, at) => {
    const [wide, high, count, across, down, step, name, sign] = text.split('#');
    return { at, wide: +wide, high: +high, count: +count, across: +across, down: +down, step: step / 1000, name, sign };
  }).findLast(({ step, wide, count, across, down }) => step > 0 && wide <= 160 && Math.ceil(count / (across * down)) <= (IS_TV ? 8 : 40));
  if (!level) return;
  const { at, wide, high, count, across, down, step, name, sign } = level;
  const sheets = await Promise.all(Array.from({ length: Math.ceil(count / (across * down)) }, (_, sheet) =>
    pixelsOf(`${base.replace('$L', at).replace('$N', name).replace('$M', sheet)}&sigh=${sign.replace('rs$', 'rs%24')}`).catch(() => null)));
  if (mine !== board) return;
  const edges = Array.from({ length: count }, (_, i) => {
    const [sheet, place] = [sheets[Math.floor(i / (across * down))], i % (across * down)];
    const one = sheet && edgesIn(sheet, wide, high, (place % across) * wide, Math.floor(place / across) * high, 2);
    // The last black line is half a picture already.
    return one && Object.fromEntries(Object.entries(one).map(([side, part]) => [side, part && part + 0.7 / (side === 'sides' ? wide : high)]));
  });
  const list = shapesIn(edges);
  if (!list) return;
  const kinds = [];
  for (const shape of list) if (!kinds.some((kind) => isSame(kind, shape))) kinds.push(shape);
  Object.assign(mine, { step, list, kinds, isMixed: kinds.length > 1 });
}
// The shapes around a moment: usually one, and two where it changes
function shapesAt(time) {
  const { step, list } = board;
  const [from, to] = [Math.floor((time - 0.4) / step), Math.ceil((time + 0.4) / step)];
  return list.slice(Math.max(0, Math.min(from, list.length - 1)), Math.max(1, to + 1));
}
// On the computer every picture of a video that changes is looked at, so the cut comes with its scene.
let seenShape = null;
function takeEdges({ id, above, below, sides }) {
  if (id !== board.id || id !== current()?.id || !board.isMixed) return;
  // The one that cuts most of what is black, and nothing that isn't
  const fits = [...board.kinds, WHOLE].filter((shape) => shape.top <= above + 0.02 && shape.low <= below + 0.02 && shape.sides <= sides + 0.02);
  seenShape = fits.sort((a, b) => b.top + b.low + 2 * b.sides - a.top - a.low - 2 * a.sides)[0];
  cutStage();
}
// A video that isn't as wide as the screen, or wider, has black around it by itself.
function withFrame({ top, low, sides }) {
  const { around = 0, beside = 0 } = state;
  return { top: Math.max(top, around), low: Math.max(low, around), sides: Math.max(sides, beside) };
}
function shapeNow() {
  const id = current()?.id;
  if (board.id === id && board.list) {
    if (!board.isMixed) return withFrame(board.kinds[0]);
    if (!IS_TV) return withFrame(seenShape ?? shapesAt(state.time)[0]);
    // A TV doesn't look at the video itself. For the moment in which it changes it is cut as both.
    const near = shapesAt(state.time);
    return withFrame(Object.fromEntries(['top', 'low', 'sides'].map((side) => [side, Math.max(...near.map((shape) => shape[side]))])));
  }
  const known = shapes.get(id)?.found;
  if (known) return withFrame(known);
  return withFrame({ ...WHOLE, top: state.bars ?? 0, low: state.bars ?? 0 }); // what was measured in the video itself
}
const isShapeKnown = () => (board.id === current()?.id && board.isDone) || false;
// Where the video leaves a part of the screen free, and there is no room behind it (the big screen, the
// small player, the line under the lists), that part gets the soft light of the video itself, and is never black.
const aura = document.querySelector('#aura canvas').getContext('2d');
let auraOf = '';
let coverAura = '';
const auraCopy = new OffscreenCanvas(32, 18).getContext('2d');
function paintAura(isLive) {
  const id = current()?.id;
  if (IS_TV || (isLive && !classList.contains('boxed'))) return;
  if (!isLive) {
    // Until the video moves it is the light of its picture.
    const picture = auraOf !== id && coverAura !== id && screens.get(id)?.querySelector('img');
    if (!picture?.complete || !picture.naturalWidth) return;
    coverAura = id;
    aura.globalAlpha = 1;
    return aura.drawImage(picture, 0, 0, 32, 18);
  }
  auraCopy.putImageData(liveLight, 0, 0);
  aura.globalAlpha = auraOf === id ? 0.3 : 1; // one scene goes over into the next
  aura.drawImage(auraCopy.canvas, 0, 0);
  auraOf = id;
}
const wantLight = () => order('light', { isWanted: !classList.contains('big') || classList.contains('boxed') });
let cutSign = '';
function cutStage() {
  const shape = shapeNow();
  for (const id of ['stage', 'halo', 'floor', 'offers', 'subs']) setShape(byId(id), shape);
  const sign = byId('stage').shape;
  if (sign === cutSign) return paintAura();
  cutSign = sign;
  classList.toggle('boxed', /[1-9]/.test(sign));
  paintAura();
  if (IS_TV) return;
  // What is around a narrow video by itself isn't in its picture.
  const { around = 0, beside = 0 } = state;
  const inPicture = (part, own) => (part > own + 0.012 ? (part - own) / (1 - 2 * own) : 0);
  order('cut', { top: inPicture(shape.top, around), low: inPicture(shape.low, around), sides: inPicture(shape.sides, beside) });
  wantLight();
}

;
// How far the song is, in the bar under the lists. Nothing is laid out or drawn while it plays: the light in the
// line is only moved, which costs next to nothing, also on a TV.

const isBarSeen = () => isStarted && view !== 'now' && !classList.contains('undocked');
let wayShown = '';
let aimed = null; // where the pointer is on the line, 0 to 1
let isPulled = false; // the point is being moved by hand
const awayFrom = (part) => `translateX(${((1 - part) * 100 * (isEnglish ? -1 : 1)).toFixed(3)}%)`;
const tell = (id, text) => byId(id).textContent !== text && (byId(id).textContent = text);
function showWay(time, length) {
  if (view === 'now') return;
  const progress = isPulled ? aimed : length ? Math.min(1, time / length) : 0;
  // On a TV once a second, and on the computer as often as the song tells where it is
  const sign = `${IS_TV ? Math.floor(time) : progress.toFixed(4)} ${length} ${current()?.id} ${isEnglish}`;
  if (sign !== wayShown) {
    wayShown = sign;
    const [lit, mark] = byId('way').children;
    lit.firstElementChild.style.transform = mark.style.transform = awayFrom(progress);
  }
  tell('dock-time', isOnAir() ? t('חי') : clock(aimed === null ? time : aimed * length));
  tell('dock-length', isOnAir() || !length ? '' : clock(length));
}
// A press on the line goes there, and the point can be pulled. Before it, a small mark shows where that is,
// and the time says when.
const partAt = ({ clientX }) => {
  const { left, right, width } = byId('way').getBoundingClientRect();
  return Math.max(0, Math.min(1, (isEnglish ? clientX - left : right - clientX) / width));
};
const lengthNow = () => state.length || current()?.length || 0;
const canSeek = () => isStarted && !isOnAir() && lengthNow();
function pointWay(event) {
  const way = byId('way');
  const length = canSeek();
  const { type } = event;
  if (type === 'pointerdown' && length && !event.button) {
    isPulled = true;
    way.setPointerCapture(event.pointerId);
  }
  const isDone = isPulled && (type === 'pointerup' || type === 'pointercancel');
  aimed = length && (isPulled || type !== 'pointerleave') ? partAt(event) : null;
  const to = aimed;
  if (isDone) isPulled = false;
  if (isDone && type === 'pointerup' && length) seek(Math.min(length - 2, to * length));
  way.lastElementChild.style.opacity = aimed === null || isPulled ? 0 : 1;
  if (aimed !== null) way.lastElementChild.style.transform = awayFrom(aimed);
  showWay(state.time, length || lengthNow());
}

;
// In the search: what kind of thing is looked for, and the pages of artists and albums.

const KINDS = [['all', 'הכול'], ['songs', 'שירים'], ['clips', 'קליפים'], ['videos', 'סרטונים'], ['live', 'הופעות'], ['albums', 'אלבומים'], ['artists', 'אמנים וערוצים']];
let kind = 'all';
let who = null; // the artist or the channel whose name was typed
let kindButtons = [];
// Songs, albums and artists come from YouTube Music, which tells no dates.
const SORTS = [['new', 'חדשים קודם'], ['old', 'ישנים קודם']];
const HAVE_DATES = ['all', 'videos', 'live'];
let sort = ''; // as YouTube finds them
let sortButtons = [];
const sortNow = () => (HAVE_DATES.includes(kind) ? sort : '');
function setSort(name) {
  sort = sort === name ? '' : name;
  showSorts();
  ask(true);
}
function showSorts() {
  for (const [i, button] of sortButtons.entries()) {
    write(button, t(SORTS[i][1]));
    button.hidden = !HAVE_DATES.includes(kind);
    button.setAttribute('aria-pressed', button.dataset.sort === sort);
  }
}
function startPages() {
  kindButtons = KINDS.map(([name]) => {
    const button = h('button', { type: 'button', 'data-kind': name });
    button.addEventListener('click', () => setKind(name));
    return button;
  });
  sortButtons = SORTS.map(([name]) => {
    const button = h('button', { type: 'button', 'data-sort': name });
    button.addEventListener('click', () => setSort(name));
    return button;
  });
  byId('kinds').append(...kindButtons, ...sortButtons);
  setKind('all', true);
  byId('who').addEventListener('click', () => who && openPage(who));
  if (!IS_TV) byId('page').addEventListener('scroll', ({ target }) => target.style.setProperty('--gone', Math.min(1, target.scrollTop / (innerHeight * 0.45))), { passive: true });
}

function setKind(name, isQuiet) {
  const isNew = kind !== name;
  kind = name;
  for (const [i, button] of kindButtons.entries()) {
    write(button, t(KINDS[i][1]));
    button.setAttribute('aria-pressed', button.dataset.kind === kind);
  }
  showSorts();
  if (!isNew || isQuiet) return;
  ask(true);
}
function showWho(artist) {
  who = artist ?? null;
  // On a TV the page of that artist is brought at once, so it is there when it is opened.
  if (IS_TV && who) atRest(() => who === artist && !keptPages.has(keyOf(artist)) && order('page', { page: artist.page, id: artist.id, params: artist.params, name: artist.name, key: keyOf(artist) }));
  const button = byId('who');
  button.hidden = !who;
  button.classList.remove('at');
  if (!who) return;
  button.replaceChildren(face(who), h('div', {}, h('b', { dir: 'auto' }, who.name), h('span', {}, inLine(who.page === 'artist' && t('אמן'), aboutOfPage(who)))), arrow());
}

const FORMS = { single: 'סינגל', ep: 'EP', album: 'אלבום' };
const aboutOfPage = ({ page, audience, followers, form, about }) => inLine(page === 'channel' && t('ערוץ'), followers && t('{0} מנויים', shortCount(followers)), audience && t('{0} מאזינים בחודש', audience), form && t(FORMS[form]), about);
// The pictures of artists are round, those of albums are square.
function face({ page, picture }) {
  const holder = h('i', { className: `face ${page}` });
  if (picture) holder.append(h('img', { alt: '', draggable: false, loading: 'lazy', referrerPolicy: 'no-referrer', src: picture }));
  return holder;
}
function arrow() {
  const sign = h('i', { className: 'sign go' });
  sign.selahHtml = drawing('<path d="M14.500 6l-6 6 6 6" />');
  return sign;
}
function pageRow(item) {
  return h('li', { role: 'option', className: 'to-page' }, face(item), h('div', {}, h('b', { dir: 'auto' }, item.name), h('span', {}, aboutOfPage(item))), h('span', {}));
}

// --- The page itself ---

const FRESH_PAGE = 20 * 60_000;
const keptPages = new Map(); // key -> { at, ...what is on it }
let pages = []; // the open one is the last; the others are the way back
const openedPage = () => pages.at(-1);
const keyOf = ({ page, id, params = '' }) => `${page} ${id} ${params} ${isEnglish}`;

function openPage(item) {
  if (openedPage()) openedPage().top = byId('page').scrollTop;
  if (view === 'now') item = { ...item, back: origin };
  if (view === 'home') item = { ...item, isFromHome: true };
  pages.push({ ...item, key: keyOf(item) });
  byId('query').blur();
  if (view !== 'search') goTo('search', true);
  showPage();
}
function closePage() {
  if (!pages.length) return;
  const { back, isFromHome } = pages.pop();
  showPage();
  if (isFromHome) return goTo('home', true); // as it was left
  if (back) { // it was opened from the song, and there one goes back to
    goTo('now');
    origin = back;
    return showReturn();
  }
  if (pages.length) return;
  showPicked();
}
function closePages() {
  if (!pages.length) return;
  pages = [];
  showPage();
}
function showPage() {
  const open = openedPage();
  byId('page').hidden = !open;
  byId('search').classList.toggle('paging', Boolean(open));
  if (!open) return byId('page').replaceChildren();
  const known = keptPages.get(open.key);
  drawPage(known);
  byId('page').scrollTop = open.top ?? 0;
  if (!known || Date.now() - known.at > FRESH_PAGE) askForPage(open);
}
function askForPage({ page, id, params, key, name }) {
  order('page', { page, id, params, key, name });
  setTimeout(() => openedPage()?.key === key && !keptPages.has(key) && takePage({ key, problem: true }), 15_000);
}
function takePage({ key, problem, ...about }) {
  const isEmpty = !['songs', 'clips', 'albums', 'singles', 'live'].some((name) => about[name]?.length);
  if (problem && keptPages.has(key)) return;
  if (!problem) {
    keptPages.delete(key);
    keptPages.set(key, { at: Date.now(), isEmpty, ...about });
    if (keptPages.size > 40) keptPages.delete(keptPages.keys().next().value);
  }
  if (openedPage()?.key !== key) return;
  const top = byId('page').scrollTop;
  drawPage(problem ? { problem } : keptPages.get(key));
  byId('page').scrollTop = top;
}

// What comes after the end of a list is brought when one comes near it.
let endWatch = null;
function atEndOf(list, box, run) {
  endWatch?.disconnect();
  const end = h('li', { className: 'ghost', 'aria-hidden': true }, h('i'));
  list.append(end);
  endWatch = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    endWatch.disconnect();
    run();
  }, { root: box, rootMargin: '900px' });
  endWatch.observe(end);
}
function takeMorePage({ key, songs, next }) {
  const about = keptPages.get(key);
  if (!about) return;
  const known = new Set(about.songs.map(({ id }) => id));
  const fresh = songs.filter(({ id }) => !known.has(id));
  about.songs.push(...fresh);
  about.next = fresh.length ? next : '';
  const list = document.querySelector('#page .newest');
  if (openedPage()?.key !== key || !list) return;
  list.querySelector('.ghost')?.remove();
  list.append(...fresh.map((song, i) => track(about.songs, about.songs.length - fresh.length + i, false)));
  watchPage(openedPage(), about, list);
}
const watchPage = ({ key, name }, about, list) => about.next && atEndOf(list, byId('page'), () => order('morePage', { key, next: about.next, name: about.name || name }));

// From the song to whoever made it
// From the place of the song, or from the large picture of the home
function openWhose() {
  const song = view === 'home' ? hero : current();
  if (!song) return;
  byId(view === 'home' ? 'hero-artist' : 'artist').classList.add('asked');
  order('whose', { id: song.id, name: names(song).artist, isVideo: Boolean(song.video) });
}
function takeWhose({ id, item }) {
  for (const name of ['artist', 'hero-artist']) byId(name).classList.remove('asked');
  const song = view === 'home' ? hero : view === 'now' ? current() : null;
  if (!song || id !== song.id) return;
  if (item) openPage(item);
  else toast(t('לא מצאתי את הדף של {0}', names(song).artist));
}

function roundButton(label, path, run, className = '') {
  const button = h('button', { type: 'button', className, title: t(label), 'aria-label': t(label) });
  button.selahHtml = drawing(path);
  button.addEventListener('click', run);
  return button;
}
function drawPage(about) {
  const open = openedPage();
  const { name = '', picture = '' } = { ...open, ...(about?.name ? { name: about.name } : {}) };
  const songs = about?.songs ?? [];
  const start = (list) => {
    playList(list);
    goTo('now');
  };
  const text = [aboutOfPage({ ...(about?.name ? about : open), page: open.page }), open.page === 'album' && songs.length ? `${songCount(songs.length)} · ${t('{0} דק׳', Math.round(songs.reduce((sum, { length }) => sum + length, 0) / 60))}` : ''].filter(Boolean).join(' · ');
  const head = h('div', { className: 'head' },
    roundButton('חזרה', '<path d="M5 12h13.500M12.500 5.500 19 12l-6.500 6.500" />', closePage, 'leave'),
    ...(['album', 'channel'].includes(open.page) ? [face({ page: open.page, picture: about?.picture || picture })] : []),
    h('div', {},
      h('h1', { dir: 'auto' }, name),
      h('p', {}, text),
      ...(songs.length ? [h('div', { className: 'do' },
        roundButton('לנגן הכול', '<path class="solid" d="M8 5v14l11-7z" />', () => start(songs), 'main'),
        roundButton('לערבב', '<path d="M3 7h3.500c5.500 0 5.500 10 11 10H21M3 17h3.500c1.800 0 3-1 4-2.300M13.500 9.300c1-1.300 2.200-2.300 4-2.300H21M18.500 4.500 21 7l-2.500 2.500M18.500 14.500 21 17l-2.500 2.500" />', () => start(shuffled(songs)))
      )] : [])
    )
  );
  const parts = [];
  if (!about) parts.push(h('ul', { className: 'tracks waiting' }, ...Array.from({ length: 5 }, () => h('li', { className: 'ghost' }, h('i')))));
  else if (about.problem || about.isEmpty) parts.push(h('p', { id: 'hint' }, t(about.problem ? 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב' : 'לא מצאתי כאן שירים שאפשר לנגן')));
  else if (open.page === 'artist') parts.push(...artistParts(open, about));
  else if (open.page === 'channel') parts.push(...channelParts(open, about));
  else if (open.page === 'grid') parts.push(h('div', { className: 'wall' }, ...about.albums.map((item) => {
    const element = tile(item);
    element.addEventListener('click', () => openPage(item));
    return element;
  })));
  else parts.push(tracks(songs, open.page === 'album'));
  const wide = open.page === 'artist' && about?.picture ? [h('img', { className: 'wide', alt: '', draggable: false, referrerPolicy: 'no-referrer', src: about.picture })] : [];
  byId('page').className = open.page;
  byId('page').replaceChildren(...wide, head, ...parts);
}

const FEW = 5;
function tracks(songs, isNumbered, shown = songs.length) {
  return h('ul', { className: `tracks${isNumbered ? ' numbered' : ''}` }, ...songs.slice(0, shown).map((_, i) => track(songs, i, isNumbered)));
}
function track(songs, i, isNumbered) {
  const song = songs[i];
  const { track, artist } = names(song);
  const isPlaying = isStarted && song.id === current()?.id;
  const row = h('li', { 'data-id': song.id, className: isPlaying ? 'playing-now' : '' }, isNumbered ? h('em', {}, i + 1) : smallCover(song.id), songText({ track, artist: song.views ? watchedBy(song) : artist }), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
  row.addEventListener('click', () => {
    if (isPlaying && current()?.id === song.id) return goTo('now');
    playList(songs, i);
    goTo('now');
  });
  return row;
}
// "Two days ago · 15K views", in place of the name of the channel, which is written above
const watchedBy = ({ views, age }) => `${timeAgo(age)} · ${t('{0} צפיות', shortCount(views))}`;
function timeAgo(age) { // in days
  const [count, unit] = age < 1 ? [age * 24, 'hour'] : age < 7 ? [age, 'day'] : age < 30 ? [age / 7, 'week'] : age < 365 ? [age / 30, 'month'] : [age / 365, 'year'];
  return new Intl.RelativeTimeFormat(isEnglish ? 'en' : 'he', { numeric: 'auto' }).format(-Math.max(1, Math.round(count)), unit).replace(/ \(\d+\)/, '');
}
// A song with a picture, an album or an artist
function tile(item) {
  const isSong = !item.page;
  const { track, artist } = isSong ? names(item) : { track: item.name, artist: aboutOfPage(item) };
  const element = h('li', { className: `tile ${item.page ?? 'clip'}`, 'data-id': item.id }, isSong ? h('i', { className: 'face' }, smallCover(item.id)) : face(item), h('div', {}, h('b', { dir: 'auto' }, track), h('span', {}, isSong ? `${item.views ? t('{0} צפיות', shortCount(item.views)) : artist} · ${clock(item.length)}` : artist)));
  if (isSong) element.append(extras(item, ['next', 'add', 'keep']));
  return element;
}
function shelf(title, items, more, open) {
  if (!items?.length) return [];
  const list = h('ul', { className: 'strip' }, ...items.map((item, i) => {
    const element = tile(item);
    element.addEventListener('click', () => {
      if (item.page) return openPage(item);
      playList(items, i);
      goTo('now');
    });
    return element;
  }));
  const place = h('section', {}, heading(title, more && items.length >= 8 ? () => openPage({ ...more, name: `${open.name} · ${title}` }) : null), list, turner(list, -1), turner(list, 1));
  const update = () => {
    const far = Math.abs(list.scrollLeft);
    place.classList.toggle('has-before', far > 4);
    place.classList.toggle('has-after', far < list.scrollWidth - list.clientWidth - 4);
  };
  list.addEventListener('scroll', update, { passive: true });
  requestAnimationFrame(update);
  return [place];
}
function heading(title, run) {
  const all = h('button', { type: 'button', className: 'more' }, t('הכול'));
  all.addEventListener('click', () => run());
  return h('h2', {}, title, ...(run ? [all] : []));
}
function channelParts(open, about) {
  const list = tracks(about.songs, false);
  list.classList.add('newest');
  watchPage(open, about, list);
  return [...shelf(t('הכי נצפים'), about.popular, null, open), h('section', {}, heading(t('הכי חדשים')), list)];
}
function artistParts(open, { songs, clips, live, albums, singles, alike, more = {} }) {
  const name = { name: open.name };
  const popular = [];
  if (songs.length) {
    const place = h('section', {});
    const draw = (isAll) => place.replaceChildren(heading(t('הכי מושמעים'), !isAll && songs.length > FEW ? () => draw(true) : null), tracks(songs, false, isAll ? songs.length : FEW));
    draw(false);
    popular.push(place);
  }
  return [
    ...popular,
    ...shelf(t('קליפים'), clips, more.clips && { page: 'list', ...more.clips }, name),
    ...shelf(t('אלבומים'), albums, more.albums && { page: 'grid', ...more.albums }, name),
    ...shelf(t('סינגלים'), singles, more.singles && { page: 'grid', ...more.singles }, name),
    ...shelf(t('הופעות'), live, more.live && { page: 'list', ...more.live }, name),
    ...shelf(t('אולי גם יתאים לך'), alike, null, name),
  ];
}

;
// The words of a song come with the times of its album. A clip begins later, stops for a
// scene in the middle and goes on. Here the times are moved to where the words are really
// heard in this video.

const fitTimes = (() => {
  const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
  const wordsOf = (text) =>
    text
      .normalize('NFD')
      .replace(/\p{M}|['’׳"״]/gu, '')
      .toLowerCase()
      .replace(/[ךםןףץ]/g, (letter) => FINALS[letter])
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);

  const STEP = 0.25; // seconds, between two shifts that are told apart
  const NEAR = 0.75; // a word is in its place when it was heard this near
  const CHANGE = 2.2; // lines that have to agree before another shift is believed

  // Every pair of the same word votes for the shift between its two times. Rare words say more.
  function shiftsOf(rows, places, count) {
    const votes = new Map();
    for (const { words } of rows) {
      for (const { word, time } of words) {
        for (const heard of places.get(word) ?? []) {
          const key = Math.round((heard - time) / STEP);
          votes.set(key, (votes.get(key) ?? 0) + 1 / count.get(word));
        }
      }
    }
    const sum = (key) => (votes.get(key) ?? 0) + (votes.get(key - 1) ?? 0) + (votes.get(key + 1) ?? 0);
    const best = [];
    const sums = new Map();
    for (const key of votes.keys()) sums.set(key, sum(key));
    for (const key of [...sums.keys()].sort((a, b) => sums.get(b) - sums.get(a))) {
      if (best.every((other) => Math.abs(other - key) > 2)) best.push(key);
      if (best.length === 24) break;
    }
    return best.map((key) => key * STEP);
  }

  const nearest = (times, time) => {
    let [low, high] = [0, times.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (times[middle] < time) low = middle + 1;
      else high = middle;
    }
    const before = times[low - 1] ?? -Infinity;
    const after = times[low] ?? Infinity;
    return time - before < after - time ? before : after;
  };
  const middleOf = (list) => list.sort((a, b) => a - b)[list.length >> 1];

  // lines: [{ time, words }] with the times of the album. sung: [{ time, words }], what was
  // heard in the video. Returns the lines in the times of the video, and which part of them
  // was found there (0 to 1).
  return (lines, sung) => {
    const none = { lines: [], share: 0 };
    const rows = lines.map(({ time, words }, i) => {
      const list = wordsOf(words);
      const pace = Math.min(0.3, Math.max(0.12, ((lines[i + 1]?.time ?? Infinity) - time) / (list.length + 1)));
      return { time, words: list.map((word, place) => ({ word, time: time + place * pace })) };
    });
    const places = new Map();
    for (const { time, words } of sung) {
      wordsOf(words).forEach((word, place) => places.set(word, [...(places.get(word) ?? []), time + place * 0.28]));
    }
    for (const times of places.values()) times.sort((a, b) => a - b);
    const count = new Map();
    for (const { words } of rows) for (const { word } of words) count.set(word, (count.get(word) ?? 0) + 1);
    for (const [word, times] of places) if (count.has(word)) count.set(word, Math.sqrt(count.get(word) * times.length));

    const shifts = shiftsOf(rows, places, count);
    if (!shifts.length) return none;
    // How much of each line is heard with each shift
    const heard = rows.map(({ words }) =>
      shifts.map((shift) => {
        let found = 0;
        let all = 0;
        for (const { word, time } of words) {
          const weight = Math.min(4, word.length);
          all += weight;
          const times = places.get(word);
          if (times && Math.abs(nearest(times, time + shift) - time - shift) < NEAR) found += weight;
        }
        return all ? found / all : 0;
      }),
    );
    // The best way through the song. It is dear to change the shift, and time never goes back:
    // where a clip leaves out a verse, the lines of that verse are left out too.
    // This is most of the work, so it is written plainly: a TV is slow.
    const scores = [heard[0]];
    const from = [shifts.map(() => null)];
    for (let i = 1; i < rows.length; i++) {
      const ways = [];
      const mine = [];
      for (let k = 0; k < shifts.length; k++) {
        const until = rows[i].time + shifts[k] - 0.3;
        let value = scores[i - 1][k];
        let bestLast = i - 1;
        let bestShift = k;
        for (let j = 0; j < shifts.length; j++) {
          if (j === k) continue;
          let last = i - 1;
          while (last > 0 && i - last < 40 && rows[last].time + shifts[j] > until) last--;
          if (rows[last].time + shifts[j] > until) continue;
          const other = scores[last][j] - CHANGE;
          if (other <= value) continue;
          value = other;
          bestLast = last;
          bestShift = j;
        }
        ways.push([bestLast, bestShift]);
        mine.push(value + heard[i][k]);
      }
      from.push(ways);
      scores.push(mine);
    }
    const path = rows.map(() => null);
    for (let at = [rows.length - 1, scores.at(-1).indexOf(Math.max(...scores.at(-1)))]; at; at = from[at[0]][at[1]]) path[at[0]] = at[1];

    // The exact shift of each part: the middle of what its words say
    const exact = [];
    let changes = -1;
    for (let i = 0; i < rows.length; ) {
      let end = i + 1;
      while (end < rows.length && path[end] === path[i]) end++;
      if (path[i] === null) {
        for (; i < end; i++) exact.push(null);
        continue;
      }
      changes++;
      const shift = shifts[path[i]];
      const said = rows.slice(i, end).flatMap(({ words }) =>
        words.slice(0, 3).flatMap(({ word, time }) => {
          const by = nearest(places.get(word) ?? [], time + shift) - time;
          return Math.abs(by - shift) < NEAR ? [by] : [];
        }));
      const by = said.length > 3 ? middleOf(said) : shift;
      for (; i < end; i++) exact.push(by);
    }
    const isHeard = rows.map((_, i) => heard[i][path[i]] ?? 0);
    const real = rows.filter(({ words }) => words.length);
    const share = real.length ? isHeard.reduce((sum, part) => sum + (part >= 0.4 ? 1 : 0), 0) / real.length : 0;
    return {
      share: share - changes * 0.02, // the simplest story is mostly the true one
      lines: lines
        .map((line, i) => ({ ...line, time: Math.max(0, Math.round((line.time + (exact[i] ?? 0)) * 100) / 100), heard: isHeard[i] }))
        .filter((_, i) => exact[i] !== null)
        .sort((a, b) => a.time - b.time),
    };
  };
})();

if (typeof module !== 'undefined') module.exports = fitTimes;

;
// Subtitles over the video. The sentences are made in ../src/subtitles.js, and shown here by
// the exact clock of the video.

let subs = { id: '', cues: [] };
let subsHeard = null; // { id, heard, isWritten }: what the player answered
let subsAt = -1; // the one that is seen now
let subsLoop = 0;

function setSubs(on) {
  save({ subs: on });
  document.querySelector('[data-do=subs]').setAttribute('aria-pressed', on);
  if (on) findSubs(true);
  else hideSub();
}
let subsAsked = { id: '', byHand: false };
async function findSubs(byHand = false) {
  hideSub();
  const song = current();
  if (!saved.subs || !song) return;
  if (subs.id === song.id && subs.cues.length) return followSubs();
  if (subsAsked.id === song.id) return (subsAsked.byHand ||= byHand);
  subsAsked = { id: song.id, byHand };
  // The page knows about this video only once it plays.
  for (let i = 0; i < 80 && !(state.isReady && state.id === song.id); i++) {
    await pause(250);
    if (song.id !== current()?.id) return;
  }
  order('subtitles', { id: song.id });
}
function takeSubs({ id, written, heard, isFine }) {
  if (id !== current()?.id) return;
  const { byHand } = subsAsked;
  subsAsked = { id: '', byHand: false };
  const found = Subtitles.heardWords(heard);
  subsHeard = { id, words: found, written };
  subs = { id, cues: written ? Subtitles.fromWritten(written, found) : Subtitles.fromHeard(found) };
  takeLyricsForSubs();
  if (!subs.cues.length && byHand && words === 'untimed') toast(t('פתח את המילים ולחץ על השורה ששרים עכשיו'));
  else if (!subs.cues.length && byHand) toast(t(isFine ? 'אין כתוביות לסרטון הזה' : 'אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  followSubs();
}
// A machine doesn't understand singing well. When the words of the song are known, they are
// shown instead, at the moments the machine heard them.
function takeLyricsForSubs() {
  const { id, words: heard, written } = subsHeard ?? {};
  const song = current();
  if (id !== song?.id || (state.length || song.length) >= LONG || words !== 'timed') return;
  const times = lines.map(({ time, words: text }) => ({ time: time + shift(), words: text }));
  if (written && heard.length) return; // people wrote it, and a machine heard when
  // Who moved the words by hand trusts the ears more than the machine.
  subs = { id, cues: written ? Subtitles.fromWritten(Subtitles.closer(written, times)) : Subtitles.fromWritten(times, shift() ? [] : heard, 1.2) };
  subsAt = -1;
  followSubs();
}

// --- The clock: the player tells the time five times a second, with the moment it looked ---

function exactTime() {
  if (!state.isPlaying || !state.isReady || !state.at) return state.time;
  const since = (performance.timeOrigin + performance.now() - state.at) / 1000;
  return state.time + Math.min(0.6, Math.max(0, since)) * (state.rate || 1) - (state.delay || 0);
}
function hideSub() {
  cancelAnimationFrame(subsLoop);
  subsLoop = 0;
  subsAt = -1;
  byId('sub').hidden = true;
}
function followSubs() {
  if (subsLoop) return;
  const next = () => {
    if (!saved.subs || subs.id !== current()?.id || !subs.cues.length) return hideSub();
    subsLoop = requestAnimationFrame(next);
    showSub(exactTime() + 0.03); // the moment the picture reaches the eye
  };
  next();
}
function showSub(time) {
  if (holding) return; // the sentence in the hand stays as it is
  const { cues } = subs;
  // Mostly it is still the same one, or the next.
  let at = subsAt >= 0 && time >= cues[subsAt].start && time < (cues[subsAt + 1]?.start ?? Infinity) ? subsAt : cues.findLastIndex(({ start }) => start <= time);
  if (at >= 0 && time >= cues[at].end) at = -1;
  // Under the mouse the last one waits for the next, so it can be taken hold of.
  if (at < 0 && !byId('sub').hidden && !classList.contains('quiet') && byId('sub').matches(':hover')) return;
  if (at !== subsAt) {
    subsAt = at;
    const words = at < 0 ? [] : cues[at].words;
    const line = h('p', { dir: 'auto' }, ...words.flatMap(({ text }, i) => [i ? ' ' : '', h('span', {}, text)]));
    byId('sub').hidden = at < 0;
    if (at >= 0) byId('sub').firstChild.replaceWith(line);
  }
  if (at < 0) return;
  const spans = byId('sub').firstChild.children;
  cues[at].words.forEach((word, i) => {
    const isSaid = word.time <= time;
    if (spans[i].classList.contains('said') !== isSaid) spans[i].classList.toggle('said', isSaid);
  });
}

// --- Their place and size ---
// Dragged anywhere on the picture, and made larger or smaller from the corners or with the
// wheel. The place is kept as a part of the picture, so it is the same on every screen.

const SIZES = { min: 0.6, max: 2.4 };
const between = (low, value, high) => Math.min(high, Math.max(low, value));
let holding = false;

function placeSubs({ place, size } = {}) {
  const { style, classList: marks } = byId('sub');
  const { x, y } = place ?? { x: 0.5, y: 1 };
  marks.toggle('placed', Boolean(place));
  style.setProperty('--x', x);
  style.setProperty('--y', y);
  style.setProperty('--size', size ?? 1);
}
function canHoldSubs() {
  const box = byId('sub');
  let kept = { place: saved.subsPlace ?? null, size: saved.subsSize ?? 1 };
  const change = (changes) => placeSubs((kept = { ...kept, ...changes }));
  const keep = () => save({ subsPlace: kept.place, subsSize: kept.size });
  placeSubs(kept);

  box.addEventListener('pointerdown', (event) => {
    if (event.button || holding) return;
    const start = { x: event.clientX, y: event.clientY };
    const from = box.getBoundingClientRect();
    const area = byId('subs').getBoundingClientRect();
    const corner = event.target.closest('i');
    const { size, place } = kept;
    // While they grow, this point of them stays where it is.
    const still = { x: from.x + from.width / 2, y: from.y + from.height * (place?.y ?? 1) };
    // Their usual place catches them when they come near, and then they are as they were.
    const space = Math.max(1, area.height - from.height);
    const usual = 1 - (isBig() ? area.height * 0.06 : area.width * 0.028) / space;
    const far = ({ x, y }) => Math.hypot(x - still.x, y - still.y);

    const resize = (now) => {
      const next = between(SIZES.min, (size * far(now)) / Math.max(20, far(start)), SIZES.max);
      change({ size: Math.abs(next - 1) < 0.03 ? 1 : Number(next.toFixed(3)) });
    };
    const drag = (now) => {
      const middle = (still.x + now.x - start.x - area.x) / area.width;
      const isCentred = Math.abs(middle - 0.5) < 0.015;
      const x = isCentred ? 0.5 : between(0, middle, 1);
      const y = between(0, (from.y + now.y - start.y - area.y) / space, 1);
      const isUsual = isCentred && Math.abs(y - usual) < 0.02;
      classList.toggle('centred', isCentred);
      change({ place: isUsual ? null : { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) } });
    };
    const move = ({ clientX: x, clientY: y }) => {
      if (!holding) {
        if (Math.hypot(x - start.x, y - start.y) < 5) return;
        holding = true;
        classList.add('holding');
      }
      (corner ? resize : drag)({ x, y });
    };
    const drop = ({ type }) => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', drop);
      box.removeEventListener('lostpointercapture', drop);
      if (!holding) return type === 'pointerup' && !corner && clickScreen(); // the video is under them
      holding = false;
      classList.remove('holding', 'centred');
      keep();
      rest();
    };
    box.setPointerCapture(event.pointerId);
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', drop);
    box.addEventListener('lostpointercapture', drop);
  });
  box.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.ctrlKey || holding) return;
    change({ size: Number(between(SIZES.min, kept.size - Math.sign(event.deltaY) * 0.05, SIZES.max).toFixed(2)) });
    keep();
  }, { passive: false });
}

;
// Is everything working? As long as it is, nothing is said about it. When something is wrong, there is a
// dot on the button of the settings, and in them what it is and how to put it right.

const MINUTE = 60_000;

// --- What is known ---

const ads = { result: '', at: 0, isChecking: false, passedIn: '' }; // passedIn: the song an ad got into
const link = { ms: null, failures: 0, askedAt: 0 }; // the connection to YouTube
let hasDevices = false; // whether the sound devices were read already

function adsStatus() {
  if (ads.isChecking) return { level: 'busy', text: 'בודק…' };
  if (ads.passedIn && ads.result === 'works') {
    return { level: 'warn', text: 'עברה פרסומת', help: 'פרסומת אחת עברה, והושתקה. נבדק שוב, והחסימה עובדת' };
  }
  if (ads.passedIn) {
    return { level: 'bad', text: 'פרסומת עברה', help: 'YouTube כנראה השתנה. אפשר לחפש שיטה אחרת', action: check, label: 'לתקן' };
  }
  if (ads.result === 'backup') {
    return { level: 'warn', text: 'מצב גיבוי', help: 'אין פרסומות, אבל חלק מהשירים יחכו כמה שניות', action: check, label: 'לנסות שוב' };
  }
  if (ads.result === 'works') return { level: 'ok', text: 'עובדת', note: ago(ads.at) };
  if (ads.result === 'failed') return { level: 'unknown', text: 'לא הצלחתי לבדוק' };
  return { level: 'unknown', text: 'עוד לא נבדק', note: t('כשיתנגן שיר') };
}

function linkStatus() {
  if (!navigator.onLine || link.failures > 1) {
    return { level: 'bad', text: 'אין חיבור', help: 'בדוק את האינטרנט. האפליקציה תמשיך לבד כשהוא יחזור', action: ping, label: 'לנסות שוב' };
  }
  if (link.ms === null) return { level: 'busy', text: 'בודק…' };
  if (link.ms > 1500) return { level: 'warn', text: 'איטי', help: 'החיבור ל־YouTube איטי, ושירים עלולים להיפתח לאט', action: ping, label: 'לבדוק שוב' };
  return { level: 'ok', text: 'מחובר', note: `${link.ms} ms` };
}

function cardStatus() {
  if (!hasDevices) return { level: 'busy', text: 'בודק…' };
  const choose = { action: () => actions.otherDevice(), label: 'לבחור אחר' };
  if (!devices.names.length) return { level: 'bad', text: 'לא נמצא', help: 'Windows לא מוצא שום כרטיס קול. בדוק את החיבור' };
  if (saved.device && !devices.names.includes(saved.device)) {
    return { level: 'warn', text: 'מנותק', note: shortName(saved.device), help: 'כרטיס הקול שבחרת לא מחובר. השיר מחכה לו', ...choose };
  }
  if (state.isLost) return { level: 'bad', text: 'אין סאונד', help: 'כרטיס הקול לא עונה. מנסה לפתוח אותו שוב', ...choose };
  return { level: 'ok', text: 'מחובר', note: shortName(saved.device || devices.usual) };
}

function ago(at) {
  const minutes = Math.floor((Date.now() - at) / MINUTE);
  return minutes < 1 ? t('נבדקה עכשיו') : t('לפני {0} דק׳', minutes);
}

// --- Checking ---

let checkTimer;
function check() {
  if (ads.isChecking || !isStarted || !state.isReady) return;
  ads.isChecking = true;
  order('check');
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => showChecked({ result: 'unknown' }), 40_000);
  showStatus();
}
function showChecked({ result }) {
  clearTimeout(checkTimer);
  ads.isChecking = false;
  if (result === 'fixed') ads.passedIn = '';
  ads.result = { works: 'works', fixed: 'works', backup: 'backup' }[result] ?? 'failed';
  ads.at = Date.now();
  showStatus();
}
function adPassed({ id }) {
  ads.passedIn = id;
  ads.result = '';
  showStatus();
  setTimeout(check, 3000); // the player looks for another way by itself; this tells how it went
}
// A song began to play, and no ad came before it.
function songStarted() {
  if (ads.passedIn === current().id) return;
  ads.passedIn = '';
  save({ stats: { ...saved.stats, songs: saved.stats.songs + 1 } });
  if (Date.now() - ads.at > 30 * MINUTE) setTimeout(check, 4000);
  showStatus();
}
function addSkipped(seconds) {
  save({ stats: { ...saved.stats, seconds: Math.max(0, saved.stats.seconds + seconds) } });
}

function ping() {
  const askedAt = (link.askedAt = Date.now());
  order('ping', { askedAt });
  setTimeout(() => link.askedAt === askedAt && pong({ askedAt, ms: null }), 6000); // no answer
}
function pong({ askedAt, ms }) {
  if (askedAt !== link.askedAt) return;
  link.askedAt = 0;
  link.failures = ms === null ? link.failures + 1 : 0;
  if (ms !== null) link.ms = ms;
  else if (link.failures === 1) setTimeout(ping, 1500); // once is not yet a problem
  showStatus();
}

// --- Showing ---

const LEVELS = ['ok', 'busy', 'unknown', 'warn', 'bad'];

function showStatus() {
  const all = { ads: adsStatus(), link: linkStatus(), card: cardStatus() };
  let worst = null;
  for (const status of Object.values(all)) {
    if (!worst || LEVELS.indexOf(status.level) > LEVELS.indexOf(worst.level)) worst = status;
  }
  const isTrouble = worst.level === 'warn' || worst.level === 'bad';
  document.querySelector('[data-do=settings]').dataset.level = isTrouble ? worst.level : '';
  const trouble = byId('trouble');
  trouble.hidden = !isTrouble;
  if (!isTrouble) return;
  trouble.dataset.level = worst.level;
  trouble.firstElementChild.textContent = t(worst.help);
  const button = trouble.lastElementChild;
  button.hidden = !worst.action;
  if (worst.action) {
    button.textContent = t(worst.label);
    button.onclick = worst.action;
  }
}

function openStatus() {
  if (Date.now() - ads.at > 10 * MINUTE || ads.result !== 'works') check();
  ping();
  showStatus();
}

function startStatus() {
  for (const change of ['online', 'offline']) window.addEventListener(change, () => (showStatus(), ping()));
  setInterval(() => !document.hidden && ping(), MINUTE);
  setInterval(() => isOpen('settings') && showStatus(), 5000);
}

;
// Small tips that come at the right moment, each only once, and a short tour for the first
// time. Whoever already did the thing by themselves is never told about it.

const HAS_TIPS = false;
const REST = 50_000; // between one tip and the next
let tipShown = '';
let tipAt = Date.now() - REST + 9000; // not in the first seconds
let tourAt = -1; // which part of the tour is open

const know = (name) => {
  if (!saved.tips.includes(name)) save({ tips: [...saved.tips, name] });
  if (tipShown === name) hideTip();
};

// --- The little drawings, which show the thing itself ---

const DRAWINGS = {
  wheel: '<svg viewBox="0 0 44 44"><rect x="12" y="5" width="20" height="34" rx="10"/><path class="roll" d="M22 11v7"/></svg>',
  arrows: '<svg viewBox="0 0 44 44"><rect class="tap a" x="3" y="14" width="17" height="17" rx="5"/><rect class="tap b" x="24" y="14" width="17" height="17" rx="5"/><path d="M13.500 19l-4 3.500 4 3.500M30.500 19l4 3.500-4 3.500"/></svg>',
  type: '<svg viewBox="0 0 44 44"><rect x="4" y="13" width="36" height="19" rx="9.500"/><path class="caret" d="M31 18v9"/><path d="M13 22.500h11"/></svg>',
  twice: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="22" rx="4"/><path class="grow" d="M12 20v-5h5M32 20v5h-5"/><path d="M16 37h12"/></svg>',
  words: '<svg viewBox="0 0 44 44"><path d="M9 13h26M15 22h20M9 31h26" opacity=".45"/><path class="sweep" d="M35 22H15"/></svg>',
  drag: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="26" rx="4"/><path class="slide" d="M13 28h18"/></svg>',
  queue: '<svg viewBox="0 0 44 44"><path d="M9 13h26M9 22h26M9 31h12"/><path class="pop" d="M31 26v10M26 31h10"/></svg>',
  paste: '<svg viewBox="0 0 44 44"><path d="M17 27l10-10M15 21l-3 3a6 6 0 0 0 8.500 8.500l3-3M29 23l3-3a6 6 0 0 0-8.500-8.500l-3 3"/></svg>',
  down: '<svg viewBox="0 0 44 44"><path class="slide" d="M15 9v17M15 26l6 9c2.500 0 4-1.500 4-4v-5h7a3 3 0 0 0 3-3.600l-2-10A3 3 0 0 0 30 9H15M9 9h6v17H9z"/></svg>',
  mini: '<svg viewBox="0 0 44 44"><rect x="5" y="9" width="34" height="26" rx="4"/><rect class="pop" x="9" y="22" width="13" height="9" rx="2"/></svg>',
};

// --- When each one is right ---

const isInSong = (seconds) => view === 'now' && isStarted && state.isPlaying && state.isReady && Date.now() - startedAt > seconds * 1000;
const TIPS = [
  { name: 'type', drawing: 'type', text: 'לחפש? פשוט תתחיל להקליד, מכל מקום', when: () => view === 'home' && Boolean(hero) },
  { name: 'wheel', drawing: 'wheel', text: 'גלגלת בעכבר מחליפה שיר', when: () => isInSong(6) && queue.length > index + 1 },
  { name: 'words', drawing: 'words', text: 'יש מילים מסונכרנות לשיר הזה', do: 'להציג', run: () => setSing(true), when: () => isInSong(10) && words === 'timed' && !saved.sing },
  { name: 'arrows', drawing: 'arrows', text: 'החצים במקלדת זזים 5 שניות בשיר', when: () => isInSong(20) },
  { name: 'subs', drawing: 'drag', text: 'אפשר לגרור את הכתוביות. גלגלת עליהן משנה את הגודל', when: () => isInSong(5) && saved.subs && !byId('sub').hidden },
  { name: 'big', drawing: 'twice', text: 'לחיצה כפולה על הסרטון פותחת מסך גדול', when: () => isInSong(30) && saved.recent.length > 1 },
  { name: 'queue', drawing: 'queue', text: 'Shift + Enter מוסיף לתור, בלי לעצור את השיר', when: () => view === 'search' && isStarted && !isIdeas() && found.length > 0 },
  { name: 'import', drawing: 'paste', text: 'העתקת קישור לפלייליסט מ־YouTube? לחץ כאן Ctrl + V', when: () => view === 'library' && !playlists.length },
  { name: 'dislike', drawing: 'down', text: '״לא אהבתי״ מדלג, ולא מביא את השיר הזה שוב', when: () => isInSong(25) && saved.recent.length > 2 },
  { name: 'dock', drawing: 'drag', text: 'את החלון הקטן אפשר לגרור לכל מקום', when: () => view !== 'now' && isBarSeen() && state.isPlaying && classList.contains('floating') },
  { name: 'mini', drawing: 'mini', text: 'הנגן הקטן נשאר מעל כל החלונות', do: 'לנסות', run: () => setMini(true), when: () => isInSong(40) && saved.recent.length > 4 },
];

function showTip(tip) {
  tipShown = tip.name;
  tipAt = Date.now();
  const picture = h('i', { 'aria-hidden': 'true' });
  picture.selahHtml = DRAWINGS[tip.drawing];
  const act = tip.do && h('button', { type: 'button' }, t(tip.do));
  act?.addEventListener('click', () => {
    know(tip.name);
    tip.run();
  });
  const close = h('button', { type: 'button', className: 'got' }, t('הבנתי'));
  close.addEventListener('click', () => know(tip.name));
  byId('tip').replaceChildren(picture, h('span', {}, t(tip.text)), ...(act ? [act] : []), close);
  byId('tip').hidden = false;
}
function hideTip() {
  tipShown = '';
  tipAt = Date.now();
  byId('tip').hidden = true;
}
setInterval(() => {
  if (!HAS_TIPS) return;
  const isBusy = panel || tourAt >= 0 || isMini() || isBig() || isAway || !byId('toast').hidden || classList.contains('offering');
  if (tipShown) {
    const { when } = TIPS.find(({ name }) => name === tipShown);
    if (Date.now() - tipAt > 11_000) know(tipShown); // there was time to read it
    else if (isBusy || !when()) hideTip(); // another moment will come
    return;
  }
  if (isBusy || typingNow() || Date.now() - tipAt < REST) return;
  const tip = TIPS.find(({ name, when }) => !saved.tips.includes(name) && when());
  if (tip) showTip(tip);
}, 1000);
const typingNow = () => view === 'search' && !found.length;

// --- The tour ---

const TOUR = [
  { scene: '<div class="t-field"><b></b><u></u></div><div class="t-line"></div><div class="t-line"></div><div class="t-line"></div>', name: 'typing', title: 'מקלידים, והשיר מתנגן', text: 'מכל מקום באפליקציה, בלי ללחוץ על כלום קודם. Enter מנגן' },
  { scene: '<div class="t-screens"><i></i><i></i><i></i><i></i></div><div class="t-mouse"><b></b></div>', name: 'wheeling', title: 'גלגלת מחליפה שיר', text: 'למטה לשיר הבא, למעלה לקודם' },
  { scene: '<div class="t-track"><b></b></div><div class="t-caps"><kbd></kbd><kbd></kbd></div>', name: 'seeking', title: 'החצים זזים בתוך השיר', text: '5 שניות בכל לחיצה. למעלה ולמטה זו העוצמה, ורווח עוצר' },
  { scene: '<div class="t-room"><b></b><i></i><i></i><i></i></div>', name: 'leaving', title: 'חוזרים, והסרטון נשאר איתך', text: 'החץ למעלה מחזיר אותך לאותו מקום, והשיר ממשיך בפינה' },
];
function openTour(at = 0) {
  if (at >= TOUR.length) return closeTour();
  setPanel('');
  hideTip();
  tourAt = at;
  const { scene, name, title, text } = TOUR[at];
  const picture = h('div', { className: `scene ${name}`, 'aria-hidden': 'true' });
  picture.selahHtml = scene;
  const caps = picture.querySelectorAll('kbd');
  if (caps.length) [caps[0].textContent, caps[1].textContent] = isEnglish ? ['←', '→'] : ['→', '←'];
  const next = h('button', { type: 'button', className: 'main' }, t(at === TOUR.length - 1 ? 'יאללה, מוזיקה' : 'הבא'));
  next.addEventListener('click', () => openTour(at + 1));
  const skip = h('button', { type: 'button' }, t('דילוג'));
  skip.addEventListener('click', closeTour);
  const dots = h('p', { className: 't-dots', 'aria-hidden': 'true' }, ...TOUR.map((_, i) => h('i', { className: i === at ? 'on' : '' })));
  byId('tour').replaceChildren(h('div', { className: 'tour-card' }, picture, h('h1', {}, t(title)), h('p', {}, t(text)), h('div', { className: 't-steps' }, next, dots, at < TOUR.length - 1 ? skip : h('span', {}))));
  byId('tour').hidden = false;
}
function closeTour() {
  tourAt = -1;
  byId('tour').hidden = true;
  tipAt = Date.now();
  save({ tips: [...new Set([...saved.tips, 'tour', 'type', 'wheel', 'arrows'])] }); // it told them already
}
// While it is open, the keys are its own.
document.addEventListener('keydown', (event) => {
  if (tourAt < 0) return;
  event.stopPropagation();
  event.preventDefault();
  const forward = isEnglish ? 'ArrowRight' : 'ArrowLeft';
  const backward = isEnglish ? 'ArrowLeft' : 'ArrowRight';
  if (event.key === 'Escape') closeTour();
  else if (event.key === 'Enter' || event.key === ' ' || event.key === forward) openTour(tourAt + 1);
  else if (event.key === backward && tourAt) openTour(tourAt - 1);
}, true);
function startTips() {
  if (HAS_TIPS && !saved.recent.length && !saved.tips.includes('tour')) setTimeout(() => tourAt < 0 && view === 'home' && openTour(), 3000); // after the lights
}
function againTips() {
  save({ tips: [] });
  openTour();
}

;
// A song for a friend: a link that opens it in EasyTube, or a page from which it can be downloaded.

const WHATSAPP = '<path d="M12 3.500a8.500 8.500 0 0 0-7.300 12.800L3.500 20.500l4.300-1.200A8.500 8.500 0 1 0 12 3.500z" /><path d="M9 8.500c-.9.900-.6 2.700 1.100 4.400s3.500 2 4.400 1.100l-1.700-1.500-1 .5c-.7-.3-1.300-.9-1.600-1.600l.5-1z" />';
const linkTo = ({ id }) => `https://easytube-app.github.io/song/#${id}`;
function share(song = current()) {
  if (!song) return;
  const { track, artist } = names(song);
  const text = [`🎵 ${[track, artist].filter(Boolean).join(' · ')}`, linkTo(song)].join('\n');
  const whatsApp = wordButton('', () => {
    closeSheet();
    bridge.share(text);
  }, 'main');
  whatsApp.selahHtml = `${drawing(WHATSAPP)}<span>${t('לשלוח בוואטסאפ')}</span>`;
  const copy = wordButton(t('להעתיק קישור'), async () => {
    await navigator.clipboard.writeText(linkTo(song)).catch(() => {});
    closeSheet();
    toast(t('הקישור הועתק'));
  });
  openSheet(t('לשלוח לחבר'), h('div', { className: 'gift' }, smallCover(song.id), songText({ track, artist })), h('div', { className: 'ends' }, whatsApp, copy));
  whatsApp.focus({ focusVisible: false });
}

// A link of ours was pressed in the browser: a song, or the code of a friend (ui/friends.js).
function openLink(link) {
  const [kind, what] = link?.split('/') ?? [];
  if (kind === 'song') openShared(what);
  if (kind === 'friend') takeCode(what);
}
// A friend sent one, and its link was pressed. Only its id is in the link; the name comes with the video.
function openShared(id) {
  if (!/^[\w-]{11}$/.test(id ?? '')) return;
  closeSheet();
  if (current()?.id === id && isStarted) return goTo('now');
  playNow({ id, title: t('שיר ששלחו לך'), author: '', length: 0 });
  current().isNameless = true;
  goTo('now');
}
function nameShared({ title, author, length }) {
  const song = current();
  if (!song.isNameless || !title || !length) return;
  delete song.isNameless;
  Object.assign(song, { title, author, length: Math.round(length) || song.length });
  save({ queue, recent: saved.recent.map((one) => (one.id === song.id ? { ...one, ...slim(song) } : one)) });
  showAround(song);
}

;
// The friends: who is here now, what they hear, and asking them to hear it together (ui/together.js).

const TV_SIGN = '<rect x="3" y="5" width="18" height="12" rx="2" /><path d="M8 21h8" />';
const PC_SIGN = '<rect x="4.500" y="4" width="15" height="11.500" rx="2" /><path d="M1.500 20h21" />';
// On what they hear: a TV or a computer
function deviceSign({ isTv }) {
  const sign = h('i', { className: 'on-what', title: t(isTv ? 'בטלוויזיה' : 'במחשב'), role: 'img', 'aria-label': t(isTv ? 'בטלוויזיה' : 'במחשב') });
  sign.selahHtml = drawing(isTv ? TV_SIGN : PC_SIGN);
  return sign;
}
function lastSeen(at) {
  const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000));
  if (minutes < 60) return t('לפני {0} דק׳', minutes);
  if (minutes < 24 * 60) return minutes < 90 ? t('לפני שעה') : t('לפני {0} שעות', Math.round(minutes / 60));
  const days = Math.round(minutes / 1440);
  return days === 1 ? t('אתמול') : t('לפני {0} ימים', days);
}

// --- The panel ---

let asking = ''; // the friend who was asked, and has not answered yet
function setAsking(id) {
  if (asking === id) return;
  asking = id;
  showFriends();
}
function askTogether(friend) {
  if (asking === friend.id) {
    tellHall('unask', { id: friend.id });
    return setAsking('');
  }
  if (asking) tellHall('unask', { id: asking });
  tellHall('ask', { id: friend.id });
}
const REFUSALS = { no: '{0}: לא עכשיו', away: '{0} כבר לא כאן', late: 'אין תשובה מ{0}', full: 'יותר מדי אנשים שומעים שם ביחד' };
function takeRefusal({ id, why }) {
  setAsking('');
  toast(t(REFUSALS[why], friends.get(id)?.name ?? ''));
}

function friendRow(friend) {
  const isWithUs = Boolean(room?.people.some(({ id }) => id === friend.id));
  const song = friend.isHere && friend.song;
  const { track, artist } = song ? names(song) : {};
  const about = !friend.isHere ? lastSeen(friend.seen) : song ? inLine(track, artist) : t('לא מתנגן כלום');
  const name = h('button', { type: 'button', className: 'whom', 'data-stop': `name ${friend.id}`, title: friend.name },
    h('b', {}, h('bdi', {}, friend.name), ...(friend.isHere ? [deviceSign(friend)] : [])),
    h('span', {}, about));
  name.addEventListener('click', () => openFriend(friend));
  const row = h('div', { className: `friend${friend.isHere ? '' : ' away'}${song && friend.on ? ' hears' : ''}` }, h('i', { className: 'what' }, ...(song ? [smallCover(song.id)] : [])), name);
  if (isWithUs) row.append(h('small', {}, t('איתך')));
  else if (friend.isHere) {
    const isAsked = asking === friend.id;
    const ask = h('button', { type: 'button', className: 'ask', 'data-stop': `ask ${friend.id}`, 'aria-pressed': isAsked, title: t(isAsked ? 'ביטול הבקשה' : 'לבקש לשמוע ביחד') }, t(isAsked ? 'מחכה…' : 'ביחד'));
    ask.addEventListener('click', () => askTogether(friend));
    row.append(ask);
  }
  return row;
}
const calmButton = (label, run, stop) => {
  const button = h('button', { type: 'button', className: 'calm', 'data-stop': stop }, label);
  button.addEventListener('click', run);
  return button;
};
function showFriends() {
  const isAnyHere = [...friends.values()].some(({ isHere }) => isHere);
  for (const button of document.querySelectorAll('[data-do=friends]')) button.toggleAttribute('data-here', isAnyHere);
  if (!isOpen('friends')) return;
  const stop = document.activeElement?.closest('#friends')?.contains(document.activeElement) && document.activeElement.dataset.stop;
  byId('friends').classList.remove('enter'); // it comes in once, and not with every change
  byId('friends').replaceChildren(...friendParts());
  if (stop) (byId('friends').querySelector(`[data-stop="${stop}"]`) ?? byId('friends').querySelector('button'))?.focus({ preventScroll: true });
}
function friendParts() {
  if (!saved.me) {
    const start = calmButton(t('להתחיל'), () => openNamer(), 'start');
    start.classList.add('main');
    return [h('p', { className: 'about' }, t('לראות מה חברים שומעים עכשיו, ולשמוע את זה ביחד: אותו שיר, באותו רגע.')), start];
  }
  const parts = [];
  if (!isInHall) parts.push(h('p', { className: 'about' }, t(isElsewhere ? 'החברים פתוחים בחלון אחר של EasyTube' : 'אין חיבור לחברים כרגע. מנסים שוב')));
  if (room) {
    parts.push(h('div', { className: 'row us' }, h('span', {}, t('שומעים ביחד'), h('small', {}, t('עם {0}', others().map(({ name }) => name).join(', ')))), calmButton(t('לצאת'), leaveRoom, 'leave')));
  }
  const all = [...friends.values()];
  const withUs = ({ id }) => Boolean(room?.people.some((one) => one.id === id));
  const here = all.filter(({ isHere }) => isHere).sort((a, b) => withUs(b) - withUs(a) || Boolean(b.song && b.on) - Boolean(a.song && a.on) || a.name.localeCompare(b.name));
  const away = all.filter(({ isHere }) => !isHere).sort((a, b) => b.seen - a.seen);
  if (here.length) parts.push(h('h3', {}, t('מחוברים עכשיו')), ...here.map(friendRow));
  if (away.length) parts.push(h('h3', {}, t('לא מחוברים')), ...away.map(friendRow));
  if (isInHall && !all.length) parts.push(h('p', { className: 'about' }, t('עוד אין כאן חברים. שולחים הזמנה, ומי שמאשר מופיע כאן.')));
  parts.push(h('div', { className: 'more' }, calmButton(t('להזמין חבר'), inviteFriend, 'invite'), calmButton(t('יש לי קוד'), openCoder, 'code')));
  const sees = h('input', { type: 'checkbox', checked: !saved.me.isShy, 'data-stop': 'shy' });
  sees.setAttribute('role', 'switch');
  sees.addEventListener('change', () => {
    save({ me: { ...saved.me, isShy: !sees.checked } });
    tellOfMe();
  });
  parts.push(h('label', { className: 'row' }, h('span', {}, t('חברים רואים מה אני שומע')), sees));
  parts.push(h('div', { className: 'row' }, h('span', {}, t('השם שלי'), h('small', {}, h('bdi', {}, saved.me.name))), calmButton(t('שינוי'), () => openNamer(), 'name')));
  return parts;
}

// One friend, and how to part from them
function openFriend(friend) {
  const drop = wordButton(t('להסיר מהחברים'), () => {
    closeSheet();
    tellHall('drop', { id: friend.id });
    toast(t('{0} כבר לא ברשימת החברים שלך', friend.name));
  }, 'new');
  const done = wordButton(t('סיום'), closeSheet, 'main');
  openSheet(friend.name, h('p', {}, t('אחרי הסרה לא רואים אחד את השני. אפשר לחזור עם הזמנה חדשה.')), h('div', { className: 'ends' }, drop, done));
  done.focus({ focusVisible: false });
}

// --- A name, and a key that only this app has. There is nothing to sign up for. ---

const newKey = () => [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
function openNamer(then) {
  const input = h('input', { type: 'text', maxLength: 24, autocomplete: 'off', spellcheck: false, dir: 'auto', placeholder: t('איך קוראים לך?'), 'aria-label': t('איך קוראים לך?'), value: saved.me?.name ?? '' });
  const finish = () => {
    const name = input.value.trim();
    if (!name) return input.focus();
    closeSheet();
    if (saved.me) {
      save({ me: { ...saved.me, name } });
      tellHall('name', { name });
    } else {
      save({ me: { key: newKey(), name, isShy: false } });
      enterHall();
    }
    showFriends();
    then?.();
  };
  input.addEventListener('keydown', (event) => event.key === 'Enter' && finish());
  const forget = saved.me && wordButton(t('למחוק אותי'), () => {
    closeSheet();
    onceInHall(() => {
      tellHall('forget');
      save({ me: null });
      leaveHall();
      toast(t('נמחקת מהחברים'));
    });
  }, 'new');
  openSheet(t(saved.me ? 'השם שלי' : 'איך יראו אותך'), input, h('p', {}, t('חברים שאישרת רואים את השם, אם אתה מחובר ומה מתנגן. אף אחד אחר לא.')),
    h('div', { className: 'ends' }, ...(forget ? [forget] : []), wordButton(t('לא עכשיו'), closeSheet), wordButton(t(saved.me ? 'לשמור' : 'להתחיל'), finish, 'main')));
  setTimeout(() => {
    input.focus();
    input.select();
  });
}

// --- An invitation: a link for WhatsApp, and the same code for a TV ---

const codeText = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;
const inviteLink = (code) => `https://easytube-app.github.io/friend/#${code}`;
function inviteFriend() {
  tellHall('invite');
}
function showCode({ code }) {
  const text = `${t('בוא נשמע מוזיקה ביחד ב־EasyTube')}\n${inviteLink(code)}`;
  const big = h('strong', { className: 'code', dir: 'ltr' }, codeText(code));
  const about = h('p', {}, t(IS_TV ? 'החבר פותח ״חברים״ ב־EasyTube, לוחץ ״יש לי קוד״ וכותב אותו.' : 'בטלוויזיה אין קישורים: שם פותחים ״חברים״, לוחצים ״יש לי קוד״ וכותבים אותו.'));
  const once = h('small', {}, t('הקוד טוב לחבר אחד, למשך שבוע'));
  if (IS_TV) {
    const done = wordButton(t('סיום'), closeSheet, 'main');
    openSheet(t('להזמין חבר'), big, about, once, h('div', { className: 'ends' }, done));
    return done.focus();
  }
  const whatsApp = wordButton('', () => {
    closeSheet();
    bridge.share(text);
  }, 'main');
  whatsApp.selahHtml = `${drawing(WHATSAPP)}<span>${t('לשלוח בוואטסאפ')}</span>`;
  const copy = wordButton(t('להעתיק קישור'), async () => {
    await navigator.clipboard.writeText(inviteLink(code)).catch(() => {});
    closeSheet();
    toast(t('הקישור הועתק'));
  });
  openSheet(t('להזמין חבר'), big, about, once, h('div', { className: 'ends' }, whatsApp, copy));
  whatsApp.focus({ focusVisible: false });
}

function openCoder() {
  const input = h('input', { type: 'text', maxLength: 9, autocomplete: 'off', spellcheck: false, dir: 'ltr', className: 'code', placeholder: 'XXXX-XXXX', 'aria-label': t('קוד של חבר') });
  const finish = () => input.value.replace(/[^A-Za-z0-9]/g, '').length === 8 ? tellHall('peek', { code: input.value }) : input.focus();
  input.addEventListener('input', () => {
    const clean = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    input.value = clean.length > 4 ? codeText(clean) : clean;
  });
  input.addEventListener('keydown', (event) => event.key === 'Enter' && finish());
  openSheet(t('קוד של חבר'), input, h('div', { className: 'ends' }, wordButton(t('לא עכשיו'), closeSheet), wordButton(t('להמשיך'), finish, 'main')));
  setTimeout(() => input.focus());
}
// The code came with a link, from the browser. Whoever is new here tells a name first.
function takeCode(code) {
  if (!HALL || !code) return;
  const peek = () => onceInHall(() => tellHall('peek', { code }));
  saved.me ? peek() : openNamer(peek);
}
const CODE_PROBLEMS = { unknown: 'הקוד לא נמצא, או שכבר השתמשו בו', own: 'זה הקוד שלך. שולחים אותו לחבר', known: '{0} כבר ברשימת החברים שלך', full: 'רשימת החברים מלאה' };
function showInviter({ problem, code, name }) {
  if (problem) return toast(t(CODE_PROBLEMS[problem], name));
  const yes = wordButton(t('כן, חברים'), () => {
    closeSheet();
    tellHall('accept', { code });
  }, 'main');
  openSheet(t('להיות חברים עם {0}?', name), h('p', {}, t('תראו אחד אצל השני מי מחובר ומה מתנגן, ותוכלו לשמוע ביחד.')), h('div', { className: 'ends' }, yes, wordButton(t('לא עכשיו'), closeSheet)));
  yes.focus({ focusVisible: false });
}

// --- A friend asks ---

let askers = []; // those who wait for an answer
function showAsked(friend) {
  askers = [...askers.filter(({ id }) => id !== friend.id), friend];
  drawAsked();
  if (isAway) updateTray(t('לשמוע ביחד עם {0}?', friend.name));
}
function hideAsked(id) {
  askers = askers.filter((one) => one.id !== id);
  drawAsked();
}
function answerAsked(id, yes) {
  hideAsked(id);
  const start = yes && isStarted && current() ? { song: slim(current()), at: exactTime(), on: state.isPlaying, next: nextForAll() } : null;
  tellHall('answer', { id, yes, ...(start && { start }) });
}
function drawAsked() {
  const box = byId('ask');
  const friend = askers[0];
  if (box.dataset.id === (friend?.id ?? '')) return;
  box.dataset.id = friend?.id ?? '';
  box.hidden = !friend;
  if (!friend) return box.replaceChildren();
  const yes = wordButton(t('ביחד'), () => answerAsked(friend.id, true), 'main');
  const no = wordButton(t('לא עכשיו'), () => answerAsked(friend.id, false));
  const { track } = friend.song ? names(friend.song) : {};
  box.replaceChildren(...(friend.song ? [h('i', { className: 'what' }, smallCover(friend.song.id))] : []),
    h('div', {}, h('b', {}, h('bdi', {}, t('לשמוע ביחד עם {0}?', friend.name)), deviceSign(friend)), h('small', {}, track ? t('מתנגן שם עכשיו: {0}', track) : t('עכשיו לא מתנגן שם כלום'))), yes, no);
  if (IS_TV) offerAnswer(yes);
}

// --- Under the screen, on the side of the song before: who hears with us ---

function showUs() {
  const box = byId('us');
  classList.toggle('together', Boolean(room));
  box.hidden = !room;
  if (!room) return;
  const [first, ...more] = others();
  const who = h('b', {}, h('bdi', {}, more.length ? t('{0} ועוד {1}', first.name, more.length) : first?.name ?? ''), ...(first && !more.length ? [deviceSign(first)] : []));
  const leave = h('button', { type: 'button', 'data-do': 'leaveRoom' }, t('לצאת'));
  box.replaceChildren(h('small', {}, t(isInHall ? 'שומעים ביחד עם' : 'מתחברים שוב…')), who, leave);
}

;
// Hearing together: two rooms or more that play the same song at the same moment. The server
// (server/hall.mjs) knows only who is a friend of whom, which song it is, and where in it. Every room plays
// its own. Nothing is connected before one has chosen a name for the friends.

const HALL = 'wss://easytube-friends.easytube-app.workers.dev'; // also in connect-src of index.html
const SECONDS = 1000;

const epoch = () => performance.timeOrigin + performance.now(); // the clock that state.at is told in
let hall = null; // the connection
let isInHall = false; // it knows who we are
let isElsewhere = false; // the same name was opened in another window
let myId = '';
let friends = new Map(); // id -> what the server tells of them
let room = null; // who we hear with, the song, and where it was when

// --- The connection ---

let tries = 0;
let againTimer;
let isAnswered = true;
const atHall = []; // what waits for the connection
function tellHall(order, data) {
  if (isInHall) hall.send(JSON.stringify({ do: order, ...data }));
}
const onceInHall = (run) => {
  if (isInHall) return run();
  atHall.push(run);
  enterHall();
};
function enterHall() {
  if (!HALL || !saved.me || hall || isElsewhere) return;
  clearTimeout(againTimer);
  const mine = (hall = new WebSocket(HALL));
  // It can also stay silent for minutes before it gives up by itself.
  const slow = setTimeout(() => mine === hall && loseHall(), 12 * SECONDS);
  mine.addEventListener('open', () => mine.send(JSON.stringify({ do: 'hello', key: saved.me.key, name: saved.me.name, isShy: saved.me.isShy, isTv: IS_TV })));
  mine.addEventListener('message', ({ data }) => {
    if (mine !== hall) return;
    isAnswered = true;
    if (data === 'pong') return;
    clearTimeout(slow);
    const { say, ...about } = JSON.parse(data);
    FROM_HALL[say]?.(about);
  });
  mine.addEventListener('close', ({ code }) => {
    clearTimeout(slow);
    if (mine === hall) loseHall(code);
  });
}
// It is gone, or as good as gone: a goodbye over a broken line can take long, and nobody waits for it.
function loseHall(code) {
  const old = hall;
  hall = null;
  isInHall = false;
  old.close();
  if (code === 4001) isElsewhere = true;
  else if (saved.me) {
    const pause = Math.min(60, 2 ** tries++) * SECONDS;
    clearTimeout(againTimer);
    againTimer = setTimeout(enterHall, pause * (0.7 + Math.random() * 0.6)); // not everybody at once
  }
  showFriends();
  showUs();
}
function leaveHall() {
  const old = hall;
  hall = null;
  isInHall = false;
  clearTimeout(againTimer);
  old?.close();
  friends = new Map();
  room = null;
  showFriends();
  showUs();
}
// As long as it is open it is asked now and then whether it still is.
function pingHall() {
  if (!isInHall) return;
  if (!isAnswered) return loseHall();
  isAnswered = false;
  hall.send('ping');
  if (room) askTime();
}
function startTogether() {
  for (const button of document.querySelectorAll('[data-do=friends]')) button.hidden = !HALL;
  if (!HALL) return;
  enterHall();
  setInterval(pingHall, 30 * SECONDS);
  const comeBack = () => {
    tries = 0;
    isElsewhere = false;
    enterHall();
  };
  window.addEventListener('online', comeBack);
  document.addEventListener('visibilitychange', () => !document.hidden && !hall && comeBack());
}

// How much the clock of the server is ahead of ours. The quickest answer tells it best.
let clockAhead = 0;
let quickest = Infinity;
const hallNow = () => epoch() + clockAhead;
const askTime = () => tellHall('tick', { sentAt: epoch() });
function takeTime({ sentAt, now }) {
  const took = epoch() - sentAt;
  if (took > quickest * 1.2 && took > 40) return;
  quickest = took;
  clockAhead = now + took / 2 - epoch();
}

const FROM_HALL = {
  welcome({ id, now }) {
    isInHall = isAnswered = true;
    tries = 0;
    myId = id;
    quickest = Infinity;
    clockAhead = now - epoch();
    for (let i = 0; i < 4; i++) setTimeout(askTime, i * 300);
    toldOfMe = '';
    tellOfMe();
    for (const run of atHall.splice(0)) run();
  },
  tick: takeTime,
  friends({ list }) {
    friends = new Map(list.map((friend) => [friend.id, friend]));
    showFriends();
  },
  friend(friend) {
    friends.set(friend.id, friend);
    showFriends();
  },
  newFriend(friend) {
    friends.set(friend.id, friend);
    closeSheet();
    showFriends();
    toast(t('{0} ברשימת החברים שלך', friend.name));
  },
  code: showCode,
  inviter: showInviter,
  asking: ({ id }) => setAsking(id),
  refused: takeRefusal,
  asked: showAsked,
  unasked: ({ id }) => hideAsked(id),
  askedYou: ({ id }) => answerAsked(id, true), // both asked at the same moment
  room: takeRoom,
};

// What the friends see: the song that plays here
let toldOfMe = '';
let tellTimer;
function tellOfMe() {
  if (!isInHall) return;
  const song = isStarted && current() && !current().isNameless ? current() : null;
  const sign = [song?.id, state.isPlaying, saved.me.isShy].join('|');
  if (sign === toldOfMe) return;
  toldOfMe = sign;
  clearTimeout(tellTimer); // of songs passed quickly only the last one is told
  tellTimer = setTimeout(() => tellHall('now', { song: song && slim(song), on: Boolean(song && state.isPlaying), isShy: saved.me.isShy }), 1200);
}

// --- The room ---

const nameInRoom = (id) => (room && id && id !== myId ? room.people.find((one) => one.id === id)?.name ?? '' : '');
const others = () => room?.people.filter(({ id }) => id !== myId) ?? [];
// Songs that go well with the last one are brought by one of us, for all.
const bringsSongs = () => !room || !isInHall || room.people[0].id === myId;

// What was done here. Until the server has heard of it, what it says is older than what we hear.
let told = { n: 0, at: -Infinity };
let waitingRoom;
let isMissed = false; // something was done here while there was no connection
function tellRoom(what, data) {
  if (!room || isFollowing) return;
  if (!isInHall) return void (isMissed ||= what !== 'next' && !data.isOwn);
  if (what === 'next' && signOf(upcoming()) === signOf(room.next)) return;
  told = { n: told.n + 1, at: performance.now() };
  if (what !== 'next') isPlaceTold = false;
  tellHall('move', { what, n: told.n, sentAt: hallNow(), ...((what === 'next' || what === 'play') && { next: nextForAll() }), ...data });
}
const isUnheard = () => told.n > (room.heard ?? 0) && performance.now() - told.at < 4 * SECONDS;
const nextForAll = () => upcoming().slice(0, 25).map((song) => ({ ...slim(song), ...(song.mine && { mine: true, by: song.by ?? myId }) }));
const signOf = (songs) => songs.slice(0, 25).map(({ id, mine }) => id + (mine ? '+' : '')).join();

function takeRoom({ left, came, isLost, ...next }) {
  const was = room;
  clearTimeout(waitingRoom);
  if (!next.id) {
    room = null;
    if (was && left) toast(t(isLost ? 'החיבור של {0} נותק. ממשיכים לבד' : 'השמיעה עם {0} הסתיימה', left));
    toldOfMe = '';
    showUs();
    showFriends();
    return showNext();
  }
  setAsking('');
  const isNew = was?.id !== next.id;
  room = next;
  if (isNew) {
    askTime();
    corrections = 0;
    toast(t('שומעים ביחד עם {0}', others().map(({ name }) => name).join(', ')));
    goTo('now');
  } else if (came) toast(t('{0} כאן', came));
  else if (left) toast(t('{0} כבר לא כאן', left));
  showUs();
  showFriends();
  if (isMissed) {
    isMissed = false;
    if (!isNew && isStarted && current()) return tellRoom('play', { song: slim(current()), at: exactTime(), on: state.isPlaying });
  }
  // Older than what was done here a moment ago
  if (isUnheard()) return void (waitingRoom = setTimeout(() => room === next && followRoom(was, isNew), 4 * SECONDS));
  followRoom(was, isNew);
}

// Where the room is in its song right now
const placeOfRoom = () => room.at + (room.on ? Math.max(0, hallNow() - room.since) / SECONDS : 0);

function followRoom(was, isNew) {
  const { song, on, next, by, what, isOwn } = room;
  // Nobody has played anything yet: whoever does brings the song.
  if (!song) return isStarted && current() && tellRoom('play', { song: slim(current()), at: exactTime(), on: state.isPlaying });
  isFollowing = true;
  try {
    const isSame = isStarted && current()?.id === song.id;
    if (!isSame) {
      const past = queue.slice(Math.max(0, index - 20), index + 1).filter(({ id }) => id !== song.id);
      queue = [...past, slim(song), ...next.filter(({ id }) => id !== song.id)];
      const isBeginning = what === 'play' && hallNow() - room.since < 3 * SECONDS;
      const at = song.isLive ? 0 : isBeginning ? room.at : placeOfRoom() + (on ? LOADS : 0);
      if (queue[past.length].length === 0 && !song.isLive) queue[past.length].isNameless = true; // the player will tell its name
      const { isNameless } = queue[past.length];
      playAt(past.length, at);
      if (isNameless) current().isNameless = true;
      if (!on) pauseHere();
    } else {
      if (signOf(upcoming()) !== signOf(next)) setUpcoming(next);
      if (on !== state.isPlaying) on ? playHere() : pauseHere();
      if (!on && state.isReady && Math.abs(state.time - room.at) > 0.5) order('seek', { to: (state.time = room.at) });
    }
    if (what !== 'next') corrections = 0;
    if (what === 'seek' && by !== myId && isSame && on) correct(placeOfRoom() + seekTakes);
  } finally {
    isFollowing = false;
  }
  showNext();
  showState();
  const name = by !== myId && nameInRoom(by);
  if (!name || isNew || isOwn || room === was || what === 'sync') return;
  if (what === 'play') toast(t('הבחירה של {0}: {1}', name, names(current()).track));
  if (what === 'on') toast(on ? t('{0} · ממשיכים', name) : t('{0} · עצירה', name));
  if (what === 'next') {
    const known = new Set(was.next.filter(isMine).map(({ id }) => id));
    const added = next.find((one) => one.by === by && !known.has(one.id));
    if (added) toast(t('{0} · נוסף לתור: {1}', name, names(added).track));
  }
}
function pauseHere() {
  state.isPlaying = false;
  if (IS_TV) wish = { isOn: false, until: performance.now() + 5000 };
  order('toggle', { isOn: false });
}
function playHere() {
  state.isPlaying = true;
  if (IS_TV) wish = { isOn: true, until: performance.now() + 5000 };
  order('toggle', { isOn: true });
}

// --- At the same moment ---

// Every room needs its own time to begin a song. The one who chose it tells where it really is once it
// plays, and the others move there. After that a jump is heard, so small differences are left alone.
const CLOSE = IS_TV ? 0.45 : 0.2;
const FAR = IS_TV ? 1.6 : 0.9;
const LOADS = IS_TV ? 1.5 : 0.5; // to open a song
let seekTakes = IS_TV ? 0.5 : 0.15; // how long the song stands still at a jump, learned with every one
let corrections = 0;
let correctedAt = -Infinity;
let isMeasured = true;
let isPlaceTold = true; // whether the others know where our song really is, after something was done here
let movesSince = 0; // since when the song plays without a break
let stoodSince = 0; // and since when it doesn't, though it should
let movedIn = ''; // the song that has begun already
let reopened = 0; // how many times, in this song

function correct(to, isOpened) {
  corrections++;
  correctedAt = performance.now();
  isMeasured = false;
  movesSince = 0;
  stoodSince = correctedAt;
  state.time = Math.max(0, to);
  state.isReady = false; // until the player tells of its new place
  isOpened ? order('play', { id: current().id, at: state.time, isOn: true }) : order('seek', { to: state.time });
}
function keepTogether() {
  tellOfMe();
  if (!room?.song || !isInHall || !isStarted || current()?.id !== room.song.id) return;
  const now = performance.now();
  if (!state.isReady || !state.isPlaying || !room.on || isOnAir()) {
    if (movesSince || !state.isPlaying) stoodSince = now;
    movesSince = 0;
    // Now and then a jump is stuck for long. Then the song is opened again, where the others are by now.
    // One that still opens for the first time is left alone.
    if (stoodSince && state.isPlaying && room.on && !isOnAir() && movedIn === room.song.id && now - stoodSince > 3500 * 2 ** reopened && reopened < 3) {
      reopened++;
      correct(placeOfRoom() + LOADS, true);
    }
    return;
  }
  if (movedIn !== room.song.id) reopened = 0;
  movedIn = room.song.id;
  stoodSince = 0;
  movesSince ||= now;
  if (isUnheard()) return; // what the server says is still old
  const isLeading = room.lead === myId;
  if (now - movesSince < (isMeasured ? 500 : 900)) return;
  const ahead = exactTime() - placeOfRoom();
  if (isLeading) {
    // If this room is stuck later, it catches up like the others.
    if (isPlaceTold) return ahead < -FAR && now - correctedAt > 6000 && correct(placeOfRoom() + seekTakes);
    isPlaceTold = true;
    if (hallNow() - room.since > 4000) return; // the others are long there: now it is this room that catches up
    tellHall('move', { what: 'sync', n: ++told.n, at: exactTime(), sentAt: hallNow(), after: current().id });
    told.at = now;
    return;
  }
  if (!isMeasured) {
    isMeasured = true;
    if (Math.abs(ahead) < 3) seekTakes = Math.max(0, Math.min(3, seekTakes - ahead * 0.7));
  }
  const isWaiting = !['sync', 'start'].includes(room.what) && hallNow() - room.since < 5000; // for the one who chose it
  if (isWaiting) return;
  const limit = corrections < 3 ? CLOSE : corrections < 6 ? FAR : 4;
  if (Math.abs(ahead) > limit && now - correctedAt > (corrections < 3 ? 1200 : 8000)) correct(placeOfRoom() + seekTakes);
}

function leaveRoom() {
  if (!room) return;
  tellHall('leaveRoom');
  room = null;
  toldOfMe = '';
  showUs();
  showFriends();
  showNext();
}

;
// The room. Shows what the player (../src/player-page.js) tells, and sends it orders.

const byId = (id) => document.getElementById(id);
const root = document.documentElement;
const { classList } = byId('selah');

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name in element && name !== 'dir') element[name] = value;
    else element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}
const clock = (seconds) => {
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const rest = String(Math.floor(seconds % 60)).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
};

// --- What is kept between uses ---

const saved = {
  queue: [], index: 0, time: 0, liked: [], disliked: [], recent: [], volume: 70, preset: 'flat', device: '', sing: false, language: 'he', keepsRunning: true, knowsTray: false,
  quality: 1080, subs: false, subsPlace: null, subsSize: 1, dockPlace: null, isFloating: false, breathe: true, skipping: true, offers: true, stats: { songs: 0, seconds: 0 },
  heard: {}, // how many times each song was heard
  ideas: { at: 0, key: '', songs: [] }, moves: {}, places: [], tips: [], // moves: how much to move the words of a song, in seconds
  ...JSON.parse(localStorage.getItem('room') ?? '{}'),
};
let saveTimer = 0;
const writeSaved = () => {
  clearTimeout(saveTimer);
  saveTimer = 0;
  localStorage.setItem('room', JSON.stringify(saved));
};
// One press saves several times, and writing takes long on a TV. There it is written once, a moment later.
const save = (changes) => {
  Object.assign(saved, changes);
  if (!IS_TV) return writeSaved();
  saveTimer ||= setTimeout(() => requestIdleCallback(() => saveTimer && writeSaved(), { timeout: 1000 }), 400);
};
if (IS_TV) {
  window.addEventListener('pagehide', () => saveTimer && writeSaved());
  document.addEventListener('visibilitychange', () => document.hidden && saveTimer && writeSaved());
}

let { queue, index } = saved;
let state = { time: 0, length: 0, isPlaying: false, isReady: false };
let isAway = false; // nobody sees the window, so nothing has to move in it
let isStarted = false; // false until the last song from the previous time is played again
const current = () => queue[index];

// "Artist - Song (Official Video)" is a file name. This is what people call the song.
function names({ title, author, video }) {
  if (video) return { track: title, artist: author }; // not a song: it is called as it is
  const { artist, track } = LyricsText.guessSong({ title, author });
  return { track: track || title, artist: artist || author };
}

// --- The player ---

const player = makePlayer();
introIsStill.then(() => byId('stage').append(player));
player.addEventListener('dom-ready', () => (playerCameAt = performance.now()), { once: true });

// The page in it has the size of the whole monitor, always (see style.css).
const PAGE = Math.max(1280, Math.min(3840, screen.width));
root.style.setProperty('--page', `${PAGE}px`);
new ResizeObserver(([{ contentRect }]) => player.style.setProperty('--scale', contentRect.width / PAGE)).observe(byId('stage'));

const waiting = []; // orders given before the page can hear them
let canHear = false;
let isFollowing = false; // what happens now was done by a friend (ui/together.js), and is not told back
const order = (type, data) => {
  if (canHear) player.send('do', { type, ...data });
  else waiting.push([type, data]);
};

const SOUNDS = {
  flat: { label: 'רגיל', bands: [0, 0, 0, 0, 0, 0] },
  bass: { label: 'בס חזק', bands: [8, 4, -2, -1, 0, 1] },
  vocal: { label: 'ווקאל', bands: [-4, -2, -1, 3, 4, 1] },
  party: { label: 'מסיבה', bands: [6, 3, -2, 0, 2, 4] },
  soft: { label: 'רך', bands: [2, 1, 0, -1, -3, -4] },
  night: { label: 'לילה', bands: [-5, -2, 0, 2, 2, -1] },
};
const isOpen = (name) => panel === name;
function sendSound() {
  const live = isAway || IS_TV ? '' : isOpen('sound') ? 'bars' : saved.breathe ? 'bass' : '';
  order('sound', { bands: SOUNDS[saved.preset].bands, night: saved.preset === 'night', live });
}

const hears = {
  hello({ id }) {
    canHear = true;
    order('quality', { to: saved.quality });
    if (isAway) order('rest', { on: true });
    order('volume', { to: saved.volume });
    if (saved.device) order('device', { name: saved.device });
    sendSound();
    for (const [type, data] of waiting.splice(0)) order(type, data);
    // The page was loaded again, and does not know what we are in the middle of.
    if (isStarted && current() && id !== current().id) order('play', { id: current().id, at: state.time });
    if (view === 'search' && asked && !found.length) order('search', { text: asked });
  },
  state(next) {
    if (!isStarted || next.id !== current()?.id) return;
    if (IS_TV) keepWish(next);
    if (next.isReady) noteCategory(next);
    nameShared(next);
    state = next;
    showState();
  },
  light: ({ pixels }) => takeLight(pixels),
  ended: ({ id }) => {
    if (id !== current()?.id) return;
    save({ places: saved.places.filter((place) => place.id !== id) });
    goOn();
  },
  next: () => step(1),
  previous: () => step(-1),
  wish: ({ isOn }) => isStarted && state.isPlaying !== isOn && toggle(true),
  failed({ id }) {
    if (id !== current()?.id) return;
    toast(t('השיר הזה לא זמין, עוברים לבא'));
    goOn();
  },
  results: showResults,
  moreResults: takeMoreResults,
  who: ({ text, artist }) => text === asked && kind === 'all' && !isIdeas() && showWho(artist),
  board: readBoard,
  edges: takeEdges,
  category: (about) => about.id === current()?.id && noteCategory(about),
  heard,
  words: takeWords,
  checked: showChecked,
  watched: (video) => setTimeout(() => watched?.(video), 300),
  ad: adPassed,
  pong,
  mix: addMix,
  row: takeRow,
  page: takePage,
  morePage: takeMorePage,
  whose: takeWhose,
  playlist: takePlaylist,
  subtitles: takeSubs,
  devices: showDevices,
};
player.addEventListener('ipc-message', ({ args }) => {
  const { type, ...data } = JSON.parse(args[0]);
  hears[type]?.(data);
});
player.addEventListener('did-start-navigation', ({ isMainFrame, isInPlace }) => {
  if (isMainFrame && !isInPlace) canHear = false;
});

// If a song does not start in time, it is asked for again, and in the end skipped.
let startedAt = 0;
let attempts = 0;
let isCounted = false;
let isHeard = false;
setInterval(() => {
  if (!isStarted || state.isReady || state.isLost || !state.isPlaying) return (startedAt = Date.now());
  if (Date.now() - startedAt < 12_000) return;
  startedAt = Date.now();
  if (!navigator.onLine) return toast(t('אין אינטרנט. השיר ימשיך כשהחיבור יחזור'));
  attempts++;
  if (attempts < 3) return order('play', { id: current().id, at: state.time });
  toast(t('השיר הזה לא נטען, עוברים לבא'));
  goOn();
}, 1000);

// --- Songs ---

const slim = ({ id, title, author, length, video, isLive, viewers }) => ({ id, title, author, length, ...(video && { video }), ...(isLive && { isLive, viewers }) });

function playAt(at, from, isOwn) { // isOwn: nobody pressed anything, the song before it ended
  if (!queue[at]) return;
  const before = current()?.id ?? '';
  if (queue[at].isLive) from = 0;
  const place = from ?? placeOf(queue[at].id);
  if (!from && place) toast(t('ממשיכים מ־{0}', clock(place)), t('מההתחלה'), () => seek(0));
  from = place;
  index = at;
  segments = [];
  opening = 0;
  queue[at] = slim(queue[at]); // it was wanted, and here it is
  isStarted = true;
  classList.remove('undocked');
  isCounted = isHeard = false;
  startedAt = Date.now();
  songCameAt = performance.now();
  attempts = 0;
  const song = current();
  if (!from && !isFollowing) from = passOpening(song, knownParts.get(song.id)?.found);
  startedFrom = from;
  seenShape = null;
  state = { time: from, length: song.length, isPlaying: true, isReady: false };
  if (IS_TV) wish = { isOn: true, until: songCameAt + 8000 };
  readyAt = Infinity;
  if (IS_TV) playSoon(song, from);
  else order('play', { id: song.id, at: from });
  save({ queue, index, time: from, recent: [{ ...slim(song), at: Date.now() }, ...saved.recent.filter(({ id }) => id !== song.id)].slice(0, 60) });
  showSong();
  tellRoom('play', { song: slim(song), at: from, ...(isOwn && { isOwn, after: before }) });
}
// To open a song keeps a TV busy for half a second, in which nothing can be drawn. So the new
// cover and name come first, and of several songs passed quickly only the last one is opened.
let playTimer;
let isWritten = true; // the whole screen of the song was drawn. Only then may the TV be held
const untilWritten = async () => {
  for (let i = 0; i < 30 && !isWritten; i++) await new Promise((done) => setTimeout(done, 16));
};
let soonAt = -Infinity;
function playSoon(song, at) {
  clearTimeout(playTimer);
  const isAlone = performance.now() - soonAt > 900; // not one of several that are passed
  soonAt = performance.now();
  const parts = at || !saved.skipping || isFollowing ? null : partsOf(song.id);
  const mine = (playTimer = setTimeout(async () => {
    // A jump right after the start makes a TV load again for seconds. So it is worth a moment to
    // hear first where the music begins.
    const found = parts && (await Promise.race([parts, new Promise((done) => setTimeout(done, 600))]));
    await untilWritten();
    if (mine !== playTimer) return;
    if (found) {
      at = startedFrom = passOpening(song, found);
      if (at) {
        state.time = at;
        tellRoom('seek', { to: at, isOwn: true, after: song.id });
      }
    }
    order('play', { id: song.id, at, isOn: state.isPlaying });
  }, isAlone ? 20 : 150));
}

// The beginning of the next song is brought while this one plays, so it starts at once.
let preparedId = '';
function prepare(id) {
  if (!id || id === preparedId || id === current()?.id) return;
  preparedId = id;
  // From the place where it will begin, or what is brought is of no use.
  Promise.race([partsOf(id), new Promise((done) => setTimeout(done, 3000))]).then((parts) => {
    const start = () => id === preparedId && order('prepare', { id, at: placeOf(id) || (saved.skipping ? openingIn(parts ?? []) : 0) });
    IS_TV ? whenLeftAlone(start) : start();
  });
}
const prepareNext = () => prepare(queue[index + 1]?.id);
// To prepare a song holds a TV for a third of a second. So it is done while the remote rests, and
// at the latest shortly before the song ends.
function whenLeftAlone(run, rest = view === 'home' ? 1700 : 2500) {
  const isEnding = isStarted && state.isPlaying && state.length && state.length - state.time < 25;
  // It waits in line for a moment, and a press may come first. Then it waits again.
  const again = () => setTimeout(() => whenLeftAlone(run, rest), 300);
  if (!isEnding && performance.now() - keyAt <= rest) return again();
  requestIdleCallback(() => (isEnding || performance.now() - keyAt > rest ? run() : again()), { timeout: 1000 });
}
const goOn = () => step(1, true);
function step(by, isOwn) {
  if (by < 0 && (state.time > opening + 4 || index === 0)) return seek(opening);
  if (by > 0 && !queue[index + 1] && current()) { // what comes after it is not known yet
    goesOnFrom = current().id;
    return askForMix();
  }
  playAt(index + by, undefined, isOwn);
}
// A TV takes a moment to do what it is told. Until then the button shows what was asked for, and
// doesn't jump back: whoever saw that pressed again, and stopped the song.
let wish = null; // { isOn, until }
let readyAt = Infinity; // when this song began to move
function keepWish(next) {
  const now = performance.now();
  if (next.isReady && next.isPlaying) readyAt = Math.min(readyAt, now);
  if (!wish) return;
  if (now > wish.until || (next.isPlaying === wish.isOn && next.isReady)) wish = null;
  else next.isPlaying = wish.isOn;
}
// A second press on a song that still opens means "play" once more.
const isJustChosen = () => performance.now() - songCameAt < 8000 && (readyAt === Infinity || performance.now() - readyAt < 700);
function toggle(isSure) {
  if (!current()) return;
  if (!isStarted) return playAt(index, saved.time > 10 ? saved.time : 0);
  if (IS_TV && isSure !== true && state.isPlaying && isJustChosen()) return;
  const time = exactTime();
  state.isPlaying = !state.isPlaying;
  tellRoom('on', { on: state.isPlaying, at: time });
  if (IS_TV) wish = { isOn: state.isPlaying, until: performance.now() + 5000 };
  order('toggle', IS_TV && { isOn: state.isPlaying });
  if (state.isPlaying) classList.remove('undocked');
  showState();
}
function seek(to, isOwn) {
  if (!isStarted) return;
  tellRoom('seek', { to, ...(isOwn && { isOwn, after: current().id }) });
  state.time = to;
  order('seek', { to });
  showState();
}
// The songs that go well with this one, so the music never stops. Asked for once a song
// plays, because the first one opens a new page and anything asked before that is lost.
let mixAskedAt = 0;
let goesOnFrom = ''; // the next song was wanted before it was known
function askForMix() {
  if (index < queue.length - 3 || Date.now() - mixAskedAt < 6000 || (!bringsSongs() && !goesOnFrom)) return;
  mixAskedAt = Date.now();
  const last = queue.at(-1);
  order('mix', { id: last.id, isVideo: last.video, lang: lang() });
}
function addMix({ id, songs, purpose }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (purpose === 'fit') return takeFitting(songs);
  if (id !== queue.at(-1)?.id) return;
  queue = [...queue, ...freshOf(wanted(songs)).map(slim)];
  if (index > 40) {
    queue = queue.slice(index - 20);
    index = 20;
  }
  queueChanged();
  if (goesOnFrom === current()?.id && queue[index + 1]) goOn();
  goesOnFrom = '';
}

// --- Now playing ---

function cover(id) {
  const image = h('img', { crossOrigin: 'anonymous', alt: '', draggable: false });
  // Old videos have no large picture. YouTube then sends a gray one, 120 wide.
  const useSmall = () => (image.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`);
  image.addEventListener('load', () => image.naturalWidth <= 120 && useSmall(), { once: true });
  image.addEventListener('error', useSmall, { once: true });
  image.src = `https://i.ytimg.com/vi/${id}/hq720.jpg`;
  return image;
}

// In a long list: a small picture, and only when it comes near
const listCover = (id) => (IS_TV ? smallCover(id) : cover(id));
const smallCover = (id) => h('img', { loading: 'lazy', crossOrigin: 'anonymous', alt: '', draggable: false, src: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` });

// Black bars in the picture of a song. Only looks at the top: logos are put on the lower one.
const strip = new OffscreenCanvas(24, 90).getContext('2d', { willReadFrequently: true });
function barsOf(image) {
  strip.drawImage(image, 0, 0, 24, 90);
  const { data } = strip.getImageData(0, 0, 24, 90);
  let rows = 0;
  while (rows < 22 && data.slice(rows * 96, (rows + 1) * 96).every((value, i) => i % 4 === 3 || value < 20)) rows++;
  return rows === 22 ? 0 : rows / 90;
}
// A square cover comes from YouTube with its sides painted in one color, and the video of it is
// black there. So the cover is made black too, or that color lies over the video for a moment.
function isSquare(image) {
  strip.drawImage(image, 0, 0, 24, 90);
  const { data } = strip.getImageData(0, 0, 24, 90);
  const place = (row, column) => (row * 24 + column) * 4;
  const isSide = (at) => [0, 1, 2].every((i) => Math.abs(data[at + i] - data[place(45, 2) + i]) < 14);
  const rows = Array.from({ length: 15 }, (_, i) => 3 + i * 6);
  return rows.every((row) => [1, 2, 3, 4, 19, 20, 21, 22].every((column) => isSide(place(row, column)))) && rows.some((row) => !isSide(place(row, 7)) || !isSide(place(row, 16)));
}

const screens = new Map(); // place in the queue + id -> element
function showScreens() {
  const used = new Set();
  for (let pos = -2; pos <= 2; pos++) {
    const song = queue[index + pos];
    if (!song) continue;
    used.add(song.id);
    let screen = screens.get(song.id);
    if (!screen) {
      const image = cover(song.id);
      screen = h('div', { className: 'tv' }, image);
      const cut = screen;
      if (!IS_TV) image.addEventListener('load', () => {
        if (image.naturalWidth <= 120) return;
        const known = shapes.get(song.id)?.found;
        if (!known) setShape(cut, { top: barsOf(image), low: barsOf(image) });
        cut.classList.toggle('square', isSquare(image) && !known?.sides);
      });
      const isKnown = shapes.get(song.id)?.isDone;
      if (!isKnown) {
        cut.classList.add('unshaped');
        setTimeout(() => cut.classList.remove('unshaped'), 500);
      }
      shapeOf(song.id).then((shape) => {
        cut.classList.remove('unshaped');
        if (shapes.get(song.id)?.found) setShape(cut, shape);
        if (shape.sides) cut.classList.remove('square');
      });
      screen.addEventListener('click', () => {
        const at = queue.findIndex(({ id }) => id === song.id);
        if (at === index) clickScreen();
        else playAt(at);
      });
      screen.dataset.pos = pos < 0 ? -2 : 2; // comes in from the side
      byId('wall').append(screen);
      if (!IS_TV || Math.abs(pos) !== 2) screen.getBoundingClientRect(); // it is where it comes from already
      screens.set(song.id, screen);
    }
    screen.dataset.pos = pos;
    screen.classList.remove('live');
  }
  for (const [id, screen] of screens) {
    if (used.has(id)) continue;
    screen.remove();
    screens.delete(id);
  }
}

function showNext() {
  const next = queue[index + 1];
  byId('upnext').hidden = !next;
  if (!next) return;
  const mine = upcoming().filter(isMine).length;
  const chooser = nameInRoom(next.by);
  byId('upnext').firstChild.textContent = chooser ? t('השיר הבא · הבחירה של {0}', chooser) : next.video && !mine ? t('הסרטון הבא') : mine ? t('השיר הבא · {0} בתור', mine) : t('השיר הבא');
  byId('upnext').lastChild.textContent = names(next).track;
}

let laterTimer;
let wordsFor = ''; // on a TV: the song whose words were asked for
function findWords() {
  if (!current() || wordsFor === current().id) return;
  wordsFor = current().id;
  findLyrics(current());
}
function showSong() {
  const song = current();
  classList.toggle('empty', !song);
  if (!song) return;
  // On a TV the pictures move at once, and what is written changes in the next moment.
  byId('stage').classList.remove('live');
  showScreens();
  if (!IS_TV) return showAround(song);
  isWritten = false;
  requestAnimationFrame(() => setTimeout(() => {
    if (song !== current()) return;
    showAround(song);
    requestAnimationFrame(() => setTimeout(() => (isWritten = true)));
  }));
}
function showAround(song) {
  const { track, artist } = names(song);
  for (const [id, text] of [['title', track], ['artist', artist], ['small-title', track], ['small-artist', artist], ['dock-title', track], ['dock-artist', artist]]) {
    const element = byId(id);
    element.textContent = text;
    if (IS_TV) continue;
    element.classList.remove('swap');
    void element.offsetWidth;
    element.classList.add('swap');
  }
  classList.toggle('video', Boolean(song.video));
  if (IS_TV) document.querySelector('#dock .peek').style.backgroundImage = `url(https://i.ytimg.com/vi/${song.id}/mqdefault.jpg)`; // on the computer it is the video itself
  document.title = `${track} · ${artist}`;
  fitTitle();
  showNext();
  showLike();
  showState();
  if (view === 'library' && shownList === QUEUE && !dragged) showLibrary(true);
  if (view === 'search') showPicked();
  if (IS_TV) {
    // Nothing else is done while the song opens, and the words only when they are looked at.
    shineOnTv();
    wordsFor = '';
    lines = [];
    active = -1;
    words = 'looking';
    clearTimeout(laterTimer);
    const isStill = () => song === current();
    setTimeout(() => {
      if (!isStill()) return;
      if (saved.subs) findSubs();
      if (saved.sing) findWords();
    }, 2200);
    laterTimer = setTimeout(() => {
      findSegments(song);
      for (const { id } of queue.slice(index + 1, index + 4)) {
        prepareLight(id);
        if (saved.skipping) partsOf(id);
      }
    }, 5500);
    return;
  }
  findLyrics(song);
  findSegments(song);
  findSubs();
}

// A long name gets smaller letters, down to half. Only then is it cut.
function fitTitle() {
  const title = byId('title');
  if (IS_TV) return title.style.setProperty('--fit', fitOnTv(title));
  title.style.setProperty('--fit', 1);
  title.style.setProperty('--fit', Math.max(0.5, Math.min(1, (title.clientWidth / title.scrollWidth) * 0.99)));
}
// To ask the page how wide the name is lays all of it out, which holds a TV for a tenth of a second.
// So the name is measured aside, and its room is asked for once in every arrangement.
const ruler = new OffscreenCanvas(1, 1).getContext('2d');
const titleRooms = new Map(); // arrangement -> how much room there is
let isRulerSet = false;
function fitOnTv(title) {
  if (!isRulerSet) {
    title.style.setProperty('--fit', 1);
    const { fontWeight, fontSize, fontFamily, letterSpacing } = getComputedStyle(title);
    ruler.font = `${fontWeight} ${fontSize} ${fontFamily}`;
    ruler.fontStretch = 'extra-condensed'; // 62.5%
    ruler.letterSpacing = letterSpacing;
    isRulerSet = true;
  }
  const place = `${innerWidth} ${['open', 'sing', 'big', 'mini'].filter((name) => classList.contains(name))}`;
  const room = titleRooms.get(place) ?? title.clientWidth;
  if (!room) return 1;
  titleRooms.set(place, room);
  return Math.max(0.5, Math.min(1, (room / ruler.measureText(title.textContent).width) * 0.99));
}
window.addEventListener('resize', fitTitle);
byId('names').addEventListener('transitionend', ({ target }) => target.id === 'names' && fitTitle()); // the panel took some of its room
document.fonts.addEventListener('loadingdone', () => {
  isRulerSet = false;
  fitTitle();
});

// The video is uncovered when the picture of the song has come to its place, and it is known how the
// video is cut. A song can start much sooner than that, and then its video was seen beside the
// picture that still moved, and jumped to its shape a second later.
let songCameAt = 0;
let uncoverTimer;
function canUncover() {
  if (byId('stage').classList.contains('live')) return true;
  const since = performance.now() - songCameAt;
  const arrives = IS_TV ? 450 : 620;
  // On a TV the picture stays until the video really moves, and not only until it could.
  if (IS_TV && since < 3000 && Math.abs(state.time - startedFrom) < 0.15) return false;
  if (since >= arrives && (isShapeKnown() || since > 1500)) return true;
  clearTimeout(uncoverTimer);
  uncoverTimer = setTimeout(showState, Math.max(60, arrives - since));
  return false;
}
let lastSaved = 0;
function showState() {
  const { time, isPlaying, isReady, isLost } = state;
  const length = state.length || current()?.length || 0;
  classList.toggle('playing', isPlaying);
  classList.toggle('waiting', isStarted && isPlaying && !isReady);
  classList.toggle('started', isStarted);
  if (isStarted && !byId('stage').classList.contains('live')) paintAura();
  if (isReady && isStarted) {
    if (canUncover()) {
      byId('stage').classList.add('live');
      screens.get(current().id)?.classList.add('live');
    }
    cutStage();
    if (!byId('stage').classList.contains('live') && screens.has(current().id)) setShape(screens.get(current().id), shapeNow());
    // The first seconds of a song belong to the song. What the answers bring is heavy for a TV, and the
    // picture stood still for a moment right after the start.
    if (!IS_TV || performance.now() - readyAt > 3500) {
      askForMix();
      if (!isCounted) {
        isCounted = true;
        songStarted();
      }
    }
  }
  classList.toggle('airing', isOnAir());
  // Written only when it changes: every writing lays the page out again.
  for (const [id, text] of [['passed', isOnAir() ? t('חי') : clock(time)], ['total', isOnAir() ? '' : clock(length)]]) if (byId(id).textContent !== text) byId(id).textContent = text;
  const bar = byId('seek');
  const isSame = IS_TV && Math.floor(time) === Math.floor(bar.value) && Number(bar.max) === Math.max(1, Math.round(length));
  if (!bar.matches(':active') && !isSame) {
    bar.max = Math.max(1, Math.round(length));
    bar.value = time;
    bar.style.setProperty('--fill', `${length ? (time / length) * 100 : 0}%`);
  }
  if (!isHeard && isReady && isPlaying && (current().video ? time - startedFrom : time) > enoughOf(current())) {
    isHeard = true;
    countHeard();
  }
  if (isReady && isPlaying && Math.abs(time - startedFrom) > (IS_TV ? 8 : 4) && (!IS_TV || view !== 'home' || length - time < 40)) prepareNext(); // in the home it is the song one rests on
  showWay(time, length);
  keepTogether();
  updateTray();
  showLost(isLost);
  followLyrics();
  skip();
  showOffers();
  if (Date.now() - lastSaved > 5000) {
    lastSaved = Date.now();
    save({ time });
    if (isStarted) rememberPlace();
  }
}

// --- The light of the room: the song's own colors ---

const light = byId('light').getContext('2d', { willReadFrequently: true });
const floor = byId('floor').getContext('2d');
let liveLight = null; // the picture of the video right now
let liveAt = 0;

function takeLight(pixels) {
  liveLight = new ImageData(Uint8ClampedArray.from(atob(pixels), (letter) => letter.charCodeAt(0)), 32, 18);
  liveAt = Date.now();
  if (isStarted && state.isPlaying && state.id === current()?.id) paintAura(true);
}
const frame = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: IS_TV }); // to read from the graphics chip holds a TV
let hue = 40;
let lastHueAt = 0;
let framed = null; // the picture that is in the small frame now

// Before the first song: a warm light that wanders slowly.
function paintDusk() {
  const time = performance.now() / 4000;
  frame.fillStyle = '#2a0f1c';
  frame.fillRect(0, 0, 32, 18);
  for (const [x, y, size, color] of [
    [9 + Math.sin(time) * 5, 5, 15, '#ff7a3c'],
    [24 + Math.cos(time * 0.8) * 5, 8 + Math.sin(time * 0.6) * 3, 14, '#c22a63'],
  ]) {
    const glow = frame.createRadialGradient(x, y, 0, x, y, size);
    glow.addColorStop(0, color);
    glow.addColorStop(1, 'transparent');
    frame.fillStyle = glow;
    frame.fillRect(0, 0, 32, 18);
  }
}

// At home the picture hides the light, and only its color is needed: once for each picture.
// Changing it little by little would repaint every button on every frame.
function shineHome() {
  const picture = document.querySelector('#hero-picture .on');
  if (!picture?.naturalWidth || picture === framed) return;
  framed = picture;
  frame.drawImage(picture, 0, 0, 32, 18);
  light.globalAlpha = 1;
  light.drawImage(frame.canvas, 0, 0);
  hue = mainHue(light, 32, 18) ?? hue;
  shownHue = hue;
  root.style.setProperty('--hue', hue.toFixed(0));
}
// On a TV the light is that of the song's cover, already soft, and drawn once for each song. That
// of the next songs is made in advance, while there is nothing else to do.
const lights = new Map(); // id -> { light, floor, hue }
function lightOf(picture) {
  frame.drawImage(picture, 0, 0, 32, 18);
  const { data } = frame.getImageData(0, 0, 32, 18);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  const brightness = Math.min(1.35, 0.34 / Math.max(0.05, sum / (data.length / 4) / 255));
  const soft = (filter) => {
    const paint = new OffscreenCanvas(128, 72).getContext('2d');
    paint.filter = filter;
    paint.drawImage(frame.canvas, -10, -6, 148, 84);
    paint.filter = 'none';
    return paint;
  };
  const room = soft(`blur(7px) saturate(1.5) brightness(${brightness})`);
  const mirror = soft('blur(4px)');
  // The reflection fades towards its edges.
  mirror.globalCompositeOperation = 'destination-in';
  for (const [to, stops] of [[[0, 0, 0, 72], [[0.2, 'transparent'], [1, '#000']]], [[0, 0, 128, 0], [[0, 'transparent'], [0.12, '#000'], [0.88, '#000'], [1, 'transparent']]]]) {
    const fade = mirror.createLinearGradient(...to);
    for (const [at, color] of stops) fade.addColorStop(at, color);
    mirror.fillStyle = fade;
    mirror.fillRect(0, 0, 128, 72);
  }
  return { light: room.canvas, floor: mirror.canvas, hue: mainHue(frame, 32, 18) };
}
// A small picture of its own, so the large one is not opened for it
function prepareLight(id) {
  if (!id || lights.has(id)) return;
  lights.set(id, null);
  const picture = new Image();
  picture.crossOrigin = 'anonymous';
  picture.src = `https://i.ytimg.com/vi/${id}/default.jpg`;
  const inTurn = () => (id === current()?.id ? null : new Promise((done) => requestIdleCallback(done, { timeout: 3000 }))); // one at a time
  picture.decode().then(inTurn).then(() => {
    lights.set(id, lightOf(picture));
    if (lights.size > 40) lights.delete(lights.keys().next().value);
    if (id === current()?.id || !current()) shineOnTv();
  }, () => lights.delete(id));
}
let litBy = '';
// A color for the whole room makes a TV work out the looks of all there is, a third of a second in which nothing moves.
// So it begins with the last one there was, before anything is drawn.
let wasLit = IS_TV && saved.hue !== undefined;
if (wasLit) root.style.setProperty('--hue', saved.hue.toFixed(0));
function shineOnTv() {
  const id = current()?.id ?? hero?.id;
  if (!id || id === litBy) return;
  const made = lights.get(id);
  if (!made) return prepareLight(id);
  litBy = id;
  for (const [paint, from] of [[light, made.light], [floor, made.floor], [aura, made.light]]) {
    if (paint.canvas.width !== 128) [paint.canvas.width, paint.canvas.height] = [128, 72];
    paint.globalCompositeOperation = 'copy';
    paint.drawImage(from, 0, 0);
  }
  if (made.hue === null || made.hue === undefined) return;
  hue = made.hue;
  // Only what is around the song takes its color (tv/tv.css), and not the closed settings, which are
  // most of what is there. The first one is for the whole room.
  for (const place of wasLit ? [...['wall', 'upnext', 'us', 'ask', 'lyrics', 'about', 'deck', 'dock', 'shade'].map(byId), document.querySelector('header')] : [root]) place.style.setProperty('--hue', hue.toFixed(0));
  wasLit = true;
  if (saved.hue !== hue) save({ hue });
}
function shine() {
  if (document.hidden || isAway || classList.contains('big')) return;
  if (view === 'home' && classList.contains('pictured') && !classList.contains('nothing')) return shineHome();
  // The place you are looking at gives the light: a search result, a list, or the song.
  const looked = classList.contains('away') ? document.querySelector('#results :is(:hover, [aria-selected=true]) > img, #library:not([inert]) #songs img, #home:not([inert]) #hero-picture .on') : null;
  const picture = looked ?? screens.get(current()?.id)?.querySelector('img');
  const isLive = !looked && liveLight && byId('stage').classList.contains('live');
  if (isLive) frame.putImageData(liveLight, 0, 0);
  else if (picture?.complete && picture.naturalWidth) {
    if (picture !== framed) frame.drawImage(picture, 0, 0, 32, 18); // a large one takes time, so only once
  }
  else if (!current()) paintDusk();
  else return;
  framed = isLive || !picture ? null : picture;
  light.globalAlpha = 0.16; // fades from one light to the next
  light.drawImage(frame.canvas, 0, 0);
  if (!looked) floor.drawImage(frame.canvas, 0, 0);
  if (Date.now() - lastHueAt < 400) return;
  lastHueAt = Date.now();

  // Dark pictures light the room more and bright ones less, so the text is always readable.
  const { data } = light.getImageData(0, 0, 32, 18);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11;
  const brightness = sum / (data.length / 4) / 255;
  byId('light').style.setProperty('--glow', Math.min(1.35, 0.34 / Math.max(0.05, brightness)).toFixed(2));

  const target = mainHue(light, 32, 18);
  if (target === null) return;
  hue = target;
  turnRoom();
}
// The room takes its color in small steps. When the browser did it (a transition of --hue), it worked
// out every color in the window again for every picture on the screen: a whole core, for seconds.
let shownHue = 40;
let turning = 0;
const hueLeft = () => ((((hue - shownHue) % 360) + 540) % 360) - 180; // the short way around the color wheel
function turnRoom() {
  if (turning || Math.abs(hueLeft()) < 4) return;
  turning = setInterval(() => {
    const left = hueLeft();
    shownHue += Math.abs(left) < 3 ? left : left * 0.3;
    root.style.setProperty('--hue', shownHue.toFixed(1));
    if (Math.abs(left) >= 3) return;
    clearInterval(turning);
    turning = 0;
  }, 80);
}
setInterval(IS_TV ? shineOnTv : shine, IS_TV ? 500 : 70);

// --- Lyrics ---

let lines = [];
let active = -1;

// The words with times were timed by the album, and a clip begins later or stops in the
// middle. So first what is heard in this video is asked for, and they are moved to it (see
// ../src/fitting.js). Without them: captions made by people, or plain words, which get their
// times from what a machine heard, or from the same words elsewhere.
// Between two heavy pieces of work a TV gets to draw, and to hear the remote.
const breath = () => IS_TV && new Promise((done) => setTimeout(done, 16));
async function findLyrics(song) {
  lines = [];
  active = -1;
  if (song.video) { // nobody sings
    words = 'none';
    showLines('none', [t('אין מילים לסרטון')]);
    return showAside();
  }
  words = 'looking';
  isByHand = false;
  showLines('none', [t('מחפש את המילים…')]);
  const isStill = () => song.id === current()?.id;
  const { track, artist } = names(song);
  const results = await bridge.lyrics({ track, artist });
  if (!isStill()) return;
  let versions = versionsOf(results ?? [], { track, artist });
  // To read, until it is known when they are sung.
  const early = setTimeout(() => isStill() && words === 'looking' && versions.length && useWords('plain', versions[0].lines), 1500);
  const length = song.length || state.length;
  const about = { track, artist, length };
  const exact = await askWords(song, 'exact');
  const auto = isStill() ? await askWords(song, 'auto') : null;
  if (!isStill()) return clearTimeout(early);
  if (!versions.length) {
    const times = await askWords(song, 'song', { ...about, anyLength: Boolean(exact || auto) });
    if (times?.length > 4) versions = [{ lines: times, lengths: [length] }];
  }
  clearTimeout(early);
  if (!isStill()) return;
  const parts = auto?.flatMap((line) => line.parts);
  let best = { share: 0 };
  for (const sung of [parts, exact]) {
    if (!sung) continue;
    for (const { lines: timed } of versions) {
      await breath();
      const fit = fitTimes(timed, sung);
      if (fit.share > best.share + (sung === exact ? 0.15 : 0)) best = fit; // the machine knows the moment of every word
    }
  }
  if (!isStill()) return;
  if (best.share >= 0.3) return useWords('timed', best.lines);
  if (exact) return useWords('timed', exact);
  // Nobody wrote and no machine heard what is sung here. The times are right when the clip is
  // as long as the song they were made for. If not, one click on the right line is enough.
  const byAlbum = () => {
    const own = versions.find(({ lengths }) => Math.abs(lengths.sort((a, b) => a - b)[lengths.length >> 1] - length) <= 2.5);
    useWords(own || shift() ? 'timed' : 'untimed', (own ?? versions[0]).lines);
    if (!own) isByHand = true;
    showAbout(words);
  };
  if (versions.length && !auto) return byAlbum();
  let plain = await askWords(song, 'described');
  const written = results && LyricsText.pickBest(results, { track, artist }, song.length);
  if (!plain && versions.length) plain = versions[0].lines.map(({ words: text }) => ({ words: text }));
  if (!plain && written?.plain) plain = written.plain.split('\n').map((text) => ({ words: text }));
  if (!plain && isStill()) plain = await askWords(song, 'plain');
  if (!isStill()) return;
  if (!plain) return useWords(auto ? 'auto' : 'none', auto ?? []);
  useWords('plain', plain); // to read, until the times are here
  const sameName = bridge.lyrics({ track });
  const texts = plain.map(({ words: text }) => text);
  const none = { lines: [], share: 0 };
  const heard = auto ? giveTimes(texts, parts, length) : none;
  let timed = heard;
  // Some days YouTube gives only half of what it heard. The same words with times are better
  // then, also when the artist's name is written in another way.
  if (heard.share < 0.75) {
    const others = ((await sameName) ?? []).filter((item) => item.synced).sort((a, b) => Math.abs(a.duration - length) - Math.abs(b.duration - length)).slice(0, 5);
    for (const item of others) {
      const same = LyricsText.parseSynced(item.synced).filter(({ words: text }) => text);
      await breath();
      if (giveTimes(texts, same, item.duration || length).share < 0.5) continue; // another song of that name
      const fit = auto ? fitTimes(same, parts) : none;
      if (fit.share >= 0.3) timed = fit;
      else if (Math.abs(item.duration - length) <= 2.5 && heard.share < 0.35) timed = giveTimes(texts, same, length);
      else continue;
      break;
    }
  }
  if (!isStill()) return;
  if (timed.share >= 0.2) useWords('timed', timed.lines);
  else if (versions.length) byAlbum();
}
// The same song is in the database many times. Those with the same times are one version:
// { lines, lengths }, lengths: of the recordings it was sent with.
function versionsOf(results, { track, artist }) {
  const { similar, parseSynced } = LyricsText;
  const versions = [];
  for (const item of results) {
    const isSame = (similar(item.track, track) && similar(item.artist, artist)) || (similar(item.track, artist) && similar(item.artist, track));
    if (!item.synced || !isSame) continue;
    const timed = parseSynced(item.synced).filter(({ words: text }) => text);
    if (timed.length < 5) continue;
    const near = ({ lines: other }) => Math.abs(other.length - timed.length) < 4 && other.slice(0, 12).every(({ time }, i) => Math.abs(time - timed[i]?.time) < 0.7);
    const known = versions.find(near);
    if (known) known.lengths.push(item.duration);
    else if (versions.length < 8) versions.push({ lines: timed, lengths: [item.duration] });
  }
  return versions.sort((a, b) => b.lengths.length - a.lengths.length);
}

let words = 'none'; // 'looking', 'timed', 'auto', 'plain', 'none', or 'untimed': only how far they are from each other is known
let untimed = [];
let isByHand = false; // the words of this song wait for a click, or got their place by one
let wordsAnswer = null; // { id, kind, done }: the question the player is working on
async function askWords({ id }, kind, song) {
  // The captions can be read only once the song plays.
  for (let i = 0; i < 60 && !(state.isReady && state.id === id); i++) {
    await new Promise((done) => setTimeout(done, 250));
    if (id !== current()?.id) return null;
  }
  return new Promise((done) => {
    wordsAnswer = { id, kind, done };
    order('words', { id, kind, song });
    setTimeout(() => done(null), 9000);
  });
}
function takeWords({ id, kind, lines: found }) {
  if (wordsAnswer?.id === id && wordsAnswer.kind === kind) wordsAnswer.done(found);
}
function useWords(kind, found) {
  words = kind;
  lines = kind === 'timed' || kind === 'auto' ? found : [];
  untimed = kind === 'untimed' ? found : [];
  active = -1;
  showLines({ auto: 'timed', untimed: 'plain untimed' }[kind] ?? kind, found.map(({ words: text }) => text));
  found.forEach(({ isNew }, i) => isNew && (byId('lines').children[i].dataset.part = ''));
  showAbout(kind);
  if (kind === 'none' && saved.sing && !classList.contains('mini')) toast(t('לא מצאתי מילים לשיר הזה'));
  showAside();
  followLyrics();
  if (saved.subs) takeLyricsForSubs();
}
function showAbout(kind) {
  const about = { auto: 'מילים אוטומטיות של YouTube, ייתכנו טעויות', plain: 'המילים בלי תזמון. אפשר לגלול', untimed: 'לחץ על השורה ששרים עכשיו, והמילים יסתנכרנו', timed: 'המילים לא בזמן?' }[kind];
  byId('about').firstChild.textContent = about ? t(about) : '';
  for (const button of byId('about').querySelectorAll('button')) button.hidden = !lines.length || (button.dataset.do === 'wordsAgain' && !isByHand);
}
function showLines(kind, texts) {
  // The words start at the side their language is read from, whatever language the app is in.
  const all = texts.join('');
  const count = (letters) => all.match(letters)?.length ?? 0;
  const side = count(/[\u0590-\u08ff]/g) * 2 > count(/\p{L}/gu) ? 'right' : 'left';
  byId('lines').style.setProperty('--text-side', kind === 'none' ? '' : side);
  byId('lyrics').className = kind;
  byId('lyrics').scrollTop = 0;
  byId('lines').style.transform = '';
  byId('lines').replaceChildren(...texts.map((text) => h('p', { dir: 'auto' }, text || '\u00a0')));
}
const shift = () => saved.moves[current()?.id] ?? 0;
function moveWords(to) {
  save({ moves: { ...saved.moves, [current().id]: to } });
  active = -2;
  followLyrics();
  if (saved.subs) takeLyricsForSubs();
}
function shiftWords(by) {
  const to = Math.round((shift() + by) * 10) / 10;
  moveWords(to);
  const text = to > 0 ? 'המילים מאוחרות ב־{0} שניות' : to < 0 ? 'המילים מוקדמות ב־{0} שניות' : 'המילים בתזמון המקורי';
  toast(t(text, Math.abs(to)));
}
function followLyrics() {
  if (!lines.length) return;
  const at = lines.findLastIndex(({ time }) => time + shift() <= state.time + 0.25);
  if (at === active) return;
  active = at;
  const rows = [...byId('lines').children];
  rows.forEach((row, i) => (row.className = i === at ? 'on' : i < at ? 'past' : ''));
  const row = rows[Math.max(0, at)];
  byId('lines').style.transform = `translateY(${byId('lyrics').clientHeight * 0.38 - row.offsetTop - row.offsetHeight / 2}px)`;
}
// The screen steps aside for the words or for the panel. Without words it stays in the middle.
function showAside() {
  const sing = saved.sing && words !== 'none' && !classList.contains('big');
  classList.toggle('sing', sing);
  classList.toggle('open', Boolean(panel));
  classList.toggle('aside', sing || Boolean(panel));
}
function setSing(sing) {
  if (sing && !saved.sing) know('words');
  save({ sing });
  if (IS_TV && sing) findWords();
  if (sing && panel) setPanel('');
  if (sing && words === 'none' && current()) toast(t('לא מצאתי מילים לשיר הזה'));
  showAside();
  document.querySelector('[data-do=sing]').setAttribute('aria-pressed', sing);
}

// --- Parts that are not music ---

const PARTS = { sponsor: 'חסות', selfpromo: 'קידום עצמי', interaction: 'בקשת לייק', intro: 'פתיח', outro: 'סיום', music_offtopic: 'קטע בלי מוזיקה' };
let segments = [];
let startedFrom = 0; // where this song was begun
let opening = 0; // where its music begins, when what is before it was passed
let passedTo = { id: '', end: 0 }; // stays also when one went back into it

// Asked for once. With it a song that is known begins right where its music does.
const knownParts = new Map(); // id -> promise of the parts, and "found" once they are there
function partsOf(id) {
  if (!knownParts.has(id)) {
    const asked = bridge.segments(id).then((found) => {
      if (found) asked.found = found;
      else knownParts.delete(id); // no connection
      return found ?? [];
    });
    knownParts.set(id, asked);
    if (knownParts.size > 80) knownParts.delete(knownParts.keys().next().value);
  }
  return knownParts.get(id);
}
function openingIn(parts, length = 0) {
  let end = 0;
  for (const part of [...parts].sort((a, b) => a.start - b.start)) if (part.start <= end + 1) end = Math.max(end, part.end);
  return length && end > length - 10 ? 0 : end;
}
function passOpening(song, parts) {
  passedTo = { id: song.id, end: 0 };
  const end = saved.skipping && parts ? openingIn(parts, song.length) : 0;
  if (!end) return 0;
  opening = end;
  passedTo.end = end;
  addSkipped(end);
  toast(t('דילגנו על {0}', t(PARTS[parts.find(({ start }) => start <= 1).category])), t('חזרה'), () => {
    if (song.id !== current()?.id) return;
    opening = 0;
    seek(0);
    addSkipped(-end);
  });
  return end;
}

async function findSegments({ id }) {
  segments = [];
  const found = await partsOf(id);
  if (id !== current()?.id) return;
  segments = found.map((part) => ({ ...part, isDone: passedTo.id === id && part.end <= passedTo.end }));
}
function skip() {
  if (!saved.skipping || !state.isPlaying || !state.isReady) return;
  const part = segments.find(({ start, end, isDone }) => !isDone && state.time >= start && state.time < end - 0.5);
  if (!part) return;
  part.isDone = true; // going back into it means it is wanted
  const seconds = part.end - state.time;
  // Every jump makes a TV load again. For a few seconds it isn't worth it.
  if (IS_TV && seconds < 6 && part.end < state.length - 1.5) return;
  addSkipped(seconds);
  if (part.end > state.length - 1.5) return goOn();
  seek(part.end, true);
  toast(t('דילגנו על {0}', t(PARTS[part.category])), t('חזרה'), () => {
    seek(part.start);
    addSkipped(-seconds);
  });
}

// --- Places ---

let view = 'home';

// Where the song was picked, as it was left: the same search, the same place in the list.
let origin = { view: 'home', spots: [] };
function rememberOrigin() {
  const spots = [...document.querySelectorAll(IS_TV ? '#results, #songs, #page, #page ul' : '#results, #songs, #rows, #rows ul, #page, #page ul')]
    .filter(({ scrollTop, scrollLeft }) => scrollTop || scrollLeft)
    .map((list) => [list, list.scrollTop, list.scrollLeft]);
  origin = { view, spots };
  showReturn();
}
function showReturn() {
  const playlist = origin.view === 'library' && playlistOf(shownList);
  const name = playlist ? nameOf(playlist) : t({ home: homeSide === 'videos' ? 'סרטונים' : 'מוזיקה', library: 'הספרייה', search: 'חיפוש' }[origin.view]);
  byId('return').lastElementChild.textContent = (origin.view === 'search' && (openedPage()?.name || byId('query').value.trim())) || name;
}
function goBack() {
  goTo(origin.view, !origin.isOld);
  for (const [list, top, left] of origin.spots) list.scrollTo({ top, left, behavior: 'instant' });
}

function goTo(next, asItWas) {
  if (next === 'now' && view !== 'now') rememberOrigin();
  classList.toggle('leaving', view === 'now' && next !== 'now');
  view = next;
  // "inert" is told to everything inside, which takes long on a TV. There such a place is only moved away.
  for (const id of ['home', 'now', 'search', 'library']) {
    if (IS_TV) byId(id).toggleAttribute('data-off', id !== next);
    else byId(id).inert = id !== next;
  }
  // The arrows don't stay on something that is gone.
  if (IS_TV && document.activeElement?.closest('[data-off]')) document.activeElement.blur();
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === next && (button.dataset.shelf ?? homeSide) === homeSide) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  classList.toggle('away', next !== 'now');
  classList.toggle('at-home', next === 'home');
  setPanel('');
  if (next !== 'search') byId('query').blur();
  if (next === 'search') {
    if (!asItWas) closePages();
    if (!pages.length) {
      byId('query').focus();
      byId('query').select();
    }
    if (!byId('query').value && !asItWas) showRecent();
    showPicked();
  }
  if (next === 'now') classList.remove('undocked');
  else showWay(state.time, state.length || current()?.length || 0);
  if (!IS_TV && isStarted) sendSound();
  if (next === 'library') IS_TV ? showLibraryAgain() : showLibrary();
  if (next === 'home' && !asItWas) IS_TV ? showHomeAgain() : showHome();
}

const songText = ({ track, artist }) => h('div', {}, h('b', { dir: 'auto' }, track), h('span', {}, artist));

let found = [];
let picked = 0;
let asked = '';
let answered = false;
let playWhenFound = false;
let askTimer;

function ask(isSameText) {
  const text = byId('query').value.trim();
  clearTimeout(askTimer);
  playWhenFound = false;
  closePages();
  if (playlistIn(text)) {
    byId('query').value = '';
    showRecent();
    return importPlaylist(playlistIn(text));
  }
  if (!text) return showRecent();
  const request = { text, kind, sort: sortNow() };
  if (isSameText === true) byId('results').classList.add('waiting');
  askTimer = setTimeout(() => {
    asked = text;
    answered = false;
    order('search', request);
    // Once more if nothing came back at all.
    askTimer = setTimeout(() => asked === text && request.kind === kind && request.sort === sortNow() && !answered && order('search', request), 5000);
  }, isSameText === true ? 0 : 260);
}
function showRecent() {
  sort = '';
  setKind('all', true);
  showWho();
  showIdeas();
  askForIdeas();
}
function showResults({ text, songs, next, purpose, kind: askedKind = 'all', sort: askedSort = '', artist }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (text !== asked || askedKind !== kind || askedSort !== sortNow() || (answered && (!songs || found.length))) return; // a late good answer still counts
  if (!songs && !answered) askTimer = setTimeout(() => order('search', { text, kind, sort: askedSort }), 1500);
  answered = true;
  showWho(artist);
  showFound(songs ?? [], songs ? t('לא מצאתי כלום על ״{0}״', text) : t('אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  if (found.length) watchResults(next);
  if (playWhenFound && found.length) choose(0);
}
// The search goes on as far as one goes down.
const watchResults = (next) => {
  endOfResults = null;
  if (!next) return;
  if (made < found.length) return (endOfResults = () => watchResults(next)); // once all of them have their row
  atEndOf(byId('results'), byId('results'), () => order('searchOn', { text: asked, kind, next }));
};
let endOfResults = null;
function takeMoreResults({ text, kind: askedKind, songs, next }) {
  if (text !== asked || askedKind !== kind || sortNow() || isIdeas()) return; // by date all of them come at once
  const known = new Set(found.map(({ id }) => id));
  const fresh = songs.filter(({ id }) => !known.has(id));
  byId('results').querySelector('.ghost')?.remove();
  byId('results').append(...fresh.map((song, i) => foundRow(song, found.length + i)));
  found.push(...fresh);
  made = found.length; // they are asked for only once all before them are there
  if (fresh.length) watchResults(next);
  showPicked();
}
function foundRow(song, i) {
  const row = song.page ? pageRow(song) : h('li', { role: 'option' }, listCover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
  if (song.ago !== undefined) row.querySelector('div').lastChild.replaceWith(h('span', { className: 'dated' }, h('bdi', {}, names(song).artist), ` · ${timeAgo(song.ago)}`));
  row.addEventListener('click', () => choose(i));
  return row;
}
function showFound(songs, hint) {
  found = songs;
  picked = 0;
  made = IS_TV ? Math.min(found.length, SCREENFUL) : found.length;
  byId('results').scrollTop = 0; // before anything changes, or the page is laid out for it
  byId('results').className = songs[0]?.page ? 'to-pages' : '';
  byId('results').replaceChildren(
    ...found.slice(0, made).map(foundRow),
    ...(found.length ? [] : [h('li', { id: 'hint' }, hint)])
  );
  if (!IS_TV) return pick(0);
  showPicked();
  makeResults();
}
// A TV shows a screenful at once. The rest is made in small parts while nobody presses, or when one comes to it.
const SCREENFUL = 8;
let made = 0; // how many of the found ones have a row
function addResults(count = 4) {
  const from = made;
  made = Math.min(found.length, from + count);
  if (made === from) return;
  byId('results').append(...found.slice(from, made).map((song, i) => foundRow(song, from + i)));
  showPicked();
  if (made === found.length) endOfResults?.();
}
function makeResults() {
  const mine = found;
  atRest(() => {
    if (found !== mine || made >= found.length || isIdeas()) return;
    addResults();
    makeResults();
  });
}
function pick(i) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  if (picked >= made - 3) addResults(Math.max(4, picked - made + 4));
  showPicked();
  byId('results').children[picked]?.scrollIntoView({ block: 'nearest', behavior: IS_TV ? 'smooth' : 'auto' });
}
// The one that Enter plays carries the button. The song that plays now shows that it does.
function showPicked() {
  if (isIdeas()) return;
  [...byId('results').children].forEach((row, at) => {
    if (row.id === 'hint' || !found[at]) return;
    const isPicked = at === picked;
    const isPlaying = isStarted && found[at].id === current()?.id;
    if (isPicked && !found[at].page) shapeOf(found[at].id); // before it is chosen
    const look = `${isPicked} ${isPlaying}`;
    if (row.look === look) return; // most of them stay as they are
    row.look = look;
    row.setAttribute('aria-selected', isPicked);
    if (IS_TV && isPicked) setTimeout(fillExtras, 60, row); // the mark comes first
    const sign = h('i', { className: isPlaying ? 'sign sounds' : 'sign' });
    if (found[at].page) return row.lastChild.replaceWith(isPicked ? arrow() : h('span', {}));
    sign.selahHtml = isPlaying ? '<b></b><b></b><b></b>' : drawing('<path d="M8.500 5.500v13l10-6.500z" />');
    row.lastChild.replaceWith(isPicked || isPlaying ? sign : h('span', {}, clock(found[at].length)));
  });
}
function choose(i) {
  if (!found[i]) return;
  if (found[i].page) return openPage(found[i]);
  if (isStarted && found[i].id === current()?.id) {
    if (!state.isPlaying) toggle();
    return goTo('now'); // it plays already, and goes on
  }
  save({ heard: { ...saved.heard, [found[i].id]: (saved.heard[found[i].id] ?? 0) + 1 } }); // picked by hand
  playNow(found[i]); // the songs that follow come from the mix
  if (IS_TV && kind === 'all' && !isIdeas() && !found[i].video) order('category', { id: found[i].id });
  if (isIdeas()) pickIdea(i);
  else pick(i);
  goTo('now');
}

const QUEUE = 2; // its place in the lists
let shownList = 0; // its place in the lists, or the id of a playlist
const songCount = (count) => (count === 1 ? t('שיר אחד') : t('{0} שירים', count));
const lists = () => [
  { name: isEnglish ? t('השירים שאהבתי') : 'אהבתי', songs: saved.liked, hint: t('לחיצה על הלב ליד שיר שומרת אותו כאן') },
  { name: t('שמעתי'), songs: saved.recent, hint: t('כאן יופיעו השירים ששמעת') },
  { name: t('בהמשך'), songs: queue.slice(index + 1), hint: t('כאן יופיעו השירים הבאים') },
];
// On a TV the library is made while the remote rests, so it is there when one comes to it.
let libraryMade = '';
const librarySign = () => JSON.stringify([shownList, saved.language, lists().map(({ songs }) => songs.map(({ id }) => id).join()), playlists.map(({ id, name, songs, at }) => [id, name, songs?.length, at])]);
function showLibraryAgain() {
  if (libraryMade !== librarySign()) return requestAnimationFrame(() => setTimeout(() => view === 'library' && showLibrary())); // the place itself comes first
  if (byId('songs').scrollTop) byId('songs').scrollTop = 0;
}
if (IS_TV) {
  setInterval(() => {
    if (document.hidden || view === 'library' || performance.now() - keyAt < 2500 || byId('splash') || libraryMade === librarySign()) return;
    requestIdleCallback(() => {
      if (view === 'library' || performance.now() - keyAt <= 400) return;
      showLibrary();
      atRest(makeIdeas); // what was heard last is new there too
    }, { timeout: 2000 });
  }, 3000);
}
function showLibrary(isSamePlace) {
  if (IS_TV) libraryMade = librarySign();
  const wasInLists = IS_TV && document.activeElement?.closest('#lists') && !isSheetOpen(); // the remote stays on the list that was chosen
  const all = lists();
  const playlist = playlistOf(shownList);
  if (!playlist && !all[shownList]) shownList = 0;
  const place = isSamePlace ? byId('songs').scrollTop : 0;
  const listsPlace = document.querySelector('#mine ul')?.scrollTop ?? 0;
  byId('lists').replaceChildren(
    ...all.map(({ name, songs }, i) => {
      const button = h('button', { type: 'button', 'aria-pressed': i === shownList }, name, h('small', {}, songCount(songs.length)));
      button.addEventListener('click', () => {
        shownList = i;
        showLibrary();
      });
      return button;
    }),
    playlistPart()
  );
  if (listsPlace) document.querySelector('#mine ul').scrollTop = listsPlace;
  readAccount();
  if (playlist && !isOwn(playlist) && Date.now() - playlist.at > STALE) updatePlaylist(playlist);
  const { songs, hint } = playlist
    ? { songs: playlist.songs ?? [], hint: t(isOwn(playlist) ? 'עוד אין כאן שירים. הסימן של הפלייליסט ליד כל שיר מוסיף אותו לכאן' : playlist.songs ? 'אין בפלייליסט הזה שירים שאפשר לנגן' : 'מביא את השירים…') }
    : all[shownList];
  const isQueue = shownList === QUEUE;
  // On a TV the first ones of a long list are there at once, and the others follow a few at a time.
  const isInParts = IS_TV && songs.length > 14 && !place && !isQueue && !isOwn(playlist);
  let made = isInParts ? 10 : songs.length;
  const rowOf = (song, i) => {
    const kinds = playlist?.id === DISLIKED ? ['restore'] : isOwn(playlist) ? ['next', 'add', 'drop'] : shownList === 0 ? ['next', 'add', 'keep', 'unlike'] : !isQueue ? ['next', 'add', 'keep'] : i ? ['next', 'keep', 'remove'] : ['remove'];
    const row = h('li', { 'data-id': song.id }, smallCover(song.id), songText(names(song)), extras(song, kinds), h('span', {}, clock(song.length)));
    row.addEventListener('click', () => {
      if (wasDragged) return;
      if (isQueue) playFromQueue(song);
      else playList(songs, i);
      goTo('now');
    });
    if (isQueue) canDrag(row);
    else if (isOwn(playlist)) canDrag(row, takeOwnOrder);
    return row;
  };
  const rows = songs.slice(0, made).map(rowOf);
  const mine = isQueue ? songs.filter(isMine).length : 0;
  if (mine) {
    if (mine < rows.length) rows.splice(mine, 0, h('li', { className: 'title', 'data-part': 'rest' }, t('ואחר כך, מההמלצות')));
    rows.unshift(h('li', { className: 'title' }, t('בחרת')));
  }
  if (playlist || (shownList === 0 && songs.length > 1)) rows.unshift(listBar(playlist ? nameOf(playlist) : all[0].name, songs, playlist));
  if (playlist?.id === DISLIKED) rows[0].querySelector('.do').remove(); // nobody wants to play these
  byId('songs').classList.toggle('queue', isQueue || isOwn(playlist));
  byId('songs').replaceChildren(...rows, ...(songs.length ? [] : [h('li', { id: 'hint' }, hint)]), ...(isOwn(playlist) ? suggestionRows(playlist) : []));
  byId('songs').scrollTop = place;
  if (wasInLists) focusOn(document.querySelector('#lists [aria-pressed="true"]'));
  const more = !isInParts ? null : (all) => {
    const from = made;
    made = all ? songs.length : from + 10;
    byId('songs').append(...songs.slice(from, made).map((song, i) => rowOf(song, from + i)));
    if (made >= songs.length) byId('songs').more = null;
  };
  byId('songs').more = more;
  const goOn = () => {
    if (byId('songs').more !== more) return;
    more();
    atRest(goOn);
  };
  if (more) atRest(goOn);
}
const isLiked = () => saved.liked.some(({ id }) => id === current()?.id);
const showLike = () => {
  document.querySelector('[data-do=like]').setAttribute('aria-pressed', isLiked());
  document.querySelector('[data-do=dislike]').setAttribute('aria-pressed', isDisliked(current()));
};
function like() {
  const song = slim(current());
  save({ liked: isLiked() ? saved.liked.filter(({ id }) => id !== song.id) : [song, ...saved.liked] });
  if (isLiked() && isDisliked(song)) saveDisliked(saved.disliked.filter(({ id }) => id !== song.id));
  showLike();
}

// From its list, without going back to the song
function unlike(song) {
  const place = saved.liked.findIndex(({ id }) => id === song.id);
  if (place < 0) return;
  const show = (liked) => {
    save({ liked });
    showLike();
    drawPlaylists();
  };
  const isAtRow = Boolean(document.activeElement?.closest('#songs li')); // with the keys, and not with the mouse
  show(saved.liked.filter(({ id }) => id !== song.id));
  // The next song stands there now, and the keys go on from it.
  const next = isAtRow && [...document.querySelectorAll('#songs li[data-id]')].at(Math.min(place, saved.liked.length - 1));
  if (next) {
    fillExtras(next);
    next.querySelector('[data-kind=unlike]')?.focus({ focusVisible: true });
  }
  toast(t('{0} הוסר מ״אהבתי״', names(song).track), t('ביטול'), () => {
    const others = saved.liked.filter(({ id }) => id !== song.id);
    show([...others.slice(0, place), song, ...others.slice(place)]);
  }, 8000);
}

// --- Sound ---

const PANELS = { sound: 'צליל', settings: 'הגדרות', friends: 'חברים' };
let panel = ''; // one of them, or closed
let panelPath = []; // where its back button leads: another panel, or the place it was opened from
function setPanel(name) {
  if (name === panel) return;
  if (!name) panelPath = [];
  else if (view !== 'now') {
    goTo('now');
    panelPath = ['place'];
  } else if (panel) panelPath = panelPath.includes(name) ? panelPath.slice(0, panelPath.indexOf(name)) : [...panelPath, panel];
  const was = panel;
  panel = name;
  if (name) {
    if (IS_TV) byId('panel').style.setProperty('--hue', hue.toFixed(0)); // once, and not with every song
    byId('panel-title').textContent = t(PANELS[name]);
    for (const one of Object.keys(PANELS)) byId(one).hidden = name !== one;
    if (!IS_TV || was) byId('panel').scrollTop = 0; // on a TV it was done when it was closed
    if (!IS_TV || !byId('devices').hidden) setDevicesOpen(false);
  } else if (IS_TV) atRest(() => !panel && (byId('panel').scrollTop = 0));
  // On a TV what is in it was made before, and what has to be asked is asked once it is open.
  if (name && (!IS_TV || settingsIn !== saved.language)) showSettings();
  if (name === 'friends') showFriends();
  if (name === 'settings') IS_TV ? setTimeout(() => isOpen('settings') && openStatus(), 700) : openStatus();
  if (name && !IS_TV) {
    // The parts come in one after the other.
    byId(name).classList.remove('enter');
    void byId(name).offsetWidth;
    byId(name).classList.add('enter');
  }
  for (const button of document.querySelectorAll('[data-do=sound], [data-do=settings], [data-do=friends]')) button.setAttribute('aria-expanded', button.dataset.do === name);
  if (IS_TV) byId('panel').toggleAttribute('data-off', !name);
  else byId('panel').inert = !name;
  if (IS_TV && document.activeElement?.closest('[data-off]')) document.activeElement.blur();
  showAside();
  // How much room there is now is known for nothing once the place is drawn.
  IS_TV ? requestAnimationFrame(() => setTimeout(fitTitle)) : fitTitle();
  sendSound();
}
function leavePanel() {
  const last = panelPath.at(-1);
  if (last && last !== 'place') return setPanel(last);
  setPanel('');
  if (last) goBack();
}

// Each sound has a small drawing: low notes on the left, high on the right.
function curve(bands) {
  const points = bands.map((gain, i) => [4 + i * 8.8, 12 - gain * 1.15]);
  let path = `M${points[0]}`;
  for (let i = 1; i < points.length; i++) {
    const middle = (points[i - 1][0] + points[i][0]) / 2;
    path += `C${middle},${points[i - 1][1]} ${middle},${points[i][1]} ${points[i]}`;
  }
  return path;
}
function showPresets() {
  byId('presets').replaceChildren(
    ...Object.entries(SOUNDS).map(([key, { label, bands }]) => {
      const button = h('button', { type: 'button', 'aria-pressed': key === saved.preset });
      button.insertAdjacentHTML('beforeend', trust(`<svg viewBox="0 0 52 24" aria-hidden="true"><path d="${curve(bands)}" /></svg>`));
      button.append(t(label));
      button.addEventListener('click', () => {
        save({ preset: key });
        sendSound();
        showPresets();
        byId('presets').children[Object.keys(SOUNDS).indexOf(key)].focus();
      });
      return button;
    })
  );
}

// The room and the drawing move with what is heard.
let beat = 0;
let heardAt = 0;
let bars = new Array(28).fill(0);
function heard({ beat: next, bars: heights }) {
  heardAt = Date.now();
  beat = next > beat ? next : beat * 0.82 + next * 0.18; // up at once, down slowly
  if (heights) bars = bars.map((old, i) => Math.max(heights[i] / 255, old * 0.86));
  breathe();
  if (isOpen('sound')) drawWave();
}
function breathe() {
  const strength = saved.breathe ? beat : 0;
  byId('light').style.opacity = (0.78 + strength * 0.22).toFixed(3);
  byId('orb').setAttribute('r', (3 + strength * 2.4).toFixed(2));
  byId('light').style.scale = (1 + strength * 0.035).toFixed(4);
  byId('halo').style.opacity = classList.contains('playing') && byId('stage').classList.contains('live') ? (strength * 0.5).toFixed(3) : 0;
}
// When nothing is heard, everything settles down.
setInterval(() => {
  if (Date.now() - heardAt < 200 || (beat < 0.01 && Math.max(...bars) < 0.01)) return;
  beat *= 0.8;
  bars = bars.map((bar) => bar * 0.8);
  breathe();
  if (isOpen('sound')) drawWave();
}, 60);

function drawWave() {
  const canvas = byId('wave');
  const [width, height] = [canvas.clientWidth, canvas.clientHeight];
  const ratio = window.devicePixelRatio;
  if (canvas.width !== Math.round(width * ratio)) [canvas.width, canvas.height] = [width * ratio, height * ratio];
  const paint = canvas.getContext('2d');
  paint.setTransform(ratio, 0, 0, ratio, 0, 0);
  paint.clearRect(0, 0, width, height);
  const x = (i) => (i / (bars.length - 1)) * width;
  const y = (i) => height - 3 - bars[i] ** 1.7 * (height - 8);
  paint.beginPath();
  paint.moveTo(0, y(0));
  for (let i = 1; i < bars.length; i++) {
    const middle = (x(i - 1) + x(i)) / 2;
    paint.bezierCurveTo(middle, y(i - 1), middle, y(i), x(i), y(i));
  }
  const { color } = getComputedStyle(canvas);
  paint.lineWidth = 3;
  paint.strokeStyle = paint.fillStyle = color;
  paint.stroke();
  paint.lineTo(width, height);
  paint.lineTo(0, height);
  paint.globalAlpha = 0.22;
  paint.fill();
  paint.globalAlpha = 1;
}

let devices = { names: [], usual: '' };
const shortName = (name) => name.match(/\((.+)\)$/)?.[1].replace(/\s*\((R|TM)\)/gi, '') ?? name; // "Speakers (Focusrite USB Audio)"
function setDevicesOpen(open) {
  byId('devices').hidden = !open;
  if (open) byId('devices').scrollIntoView({ block: 'nearest' });
  byId('device').setAttribute('aria-expanded', open);
  byId('device').lastChild.textContent = open ? t('סגירה') : t('החלפה');
}
function showDevices(next = devices) {
  if (next !== devices) hasDevices = true;
  devices = next;
  byId('device').children[1].textContent = shortName(saved.device || devices.usual) || t('ברירת המחדל');
  const choices = [...devices.names.map((name) => [name, shortName(name), '']), ['', t('מה ש־Windows בוחר'), '']];
  if (saved.device && !devices.names.includes(saved.device)) choices.unshift([saved.device, shortName(saved.device), t('מנותק')]);
  byId('devices').replaceChildren(
    ...choices.map(([name, label, note]) => {
      const isChosen = name === saved.device;
      const button = h('button', { type: 'button', 'aria-pressed': isChosen }, h('span', {}, h('bdi', {}, label), note && h('small', {}, note)));
      button.insertAdjacentHTML('beforeend', trust('<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.500 4.500 4.500L19 7.500" /></svg>'));
      button.addEventListener('click', () => {
        save({ device: name });
        order('device', { name });
        showDevices();
        setDevicesOpen(false);
      });
      return button;
    })
  );
  showLost(state.isLost);
  showStatus();
}
byId('device').addEventListener('click', () => setDevicesOpen(byId('devices').hidden));
function showLost(isLost) {
  byId('lost').hidden = !isLost;
  if (classList.contains('lost') === Boolean(isLost)) return;
  classList.toggle('lost', Boolean(isLost));
  showStatus();
}

let flashTimer;
function setVolume(to, isQuiet) {
  save({ volume: Math.round(Math.max(0, Math.min(100, to))) });
  const text = `${saved.volume}%`;
  byId('volume').value = saved.volume;
  byId('volume').style.setProperty('--fill', text);
  byId('percent').textContent = text;
  classList.toggle('silent', saved.volume === 0);
  order('volume', { to: saved.volume });
  if (!isQuiet) flash(text);
}
function flash(text) {
  byId('flash').textContent = text;
  byId('flash').classList.add('on');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => byId('flash').classList.remove('on'), 700);
}
let loudBefore = 50;
function mute() {
  if (saved.volume) loudBefore = saved.volume;
  setVolume(saved.volume ? 0 : loudBefore);
}

// --- The icon next to the clock (../src/tray.js) ---

let trayKey = '';
function updateTray(hint) {
  const song = current() ? Object.values(names(current())).join(' · ') : '';
  const isPlaying = isStarted && state.isPlaying;
  const key = [song, isPlaying, saved.language, saved.keepsRunning].join('|');
  if (key === trayKey && !hint) return;
  trayKey = key;
  const words = { name: 'EasyTube', play: t('נגן'), pause: t('עצירה'), next: t('הבא'), back: t('הקודם'), open: t('פתיחה'), quit: t('יציאה') };
  bridge.tray({ song, isPlaying, keepsRunning: saved.keepsRunning, words, hint });
}
// The window was minimized or hidden, or is seen again. Of a song that began meanwhile it isn't known how
// its video is cut, so its cover stays over it for that moment.
function lookAway(on) {
  isAway = on;
  order('rest', { on });
  sendSound();
  if (on || !isStarted || state.isShaped) return;
  byId('stage').classList.remove('live');
  screens.get(current().id)?.classList.remove('live');
  songCameAt = performance.now();
}
bridge.onOrder((order) => {
  if (order === 'unseen' || order === 'seen') return lookAway(order === 'unseen');
  if (order === 'hiding' || order === 'shown') {
    isAway = order === 'hiding';
    if (isAway) {
      setMini(false);
      setBig(false, true);
      if (!saved.knowsTray) {
        save({ knowsTray: true });
        updateTray(t('עדיין כאן, ליד השעון. ליציאה: לחיצה ימנית על האייקון'));
      }
    }
    return sendSound();
  }
  actions[order]?.();
});

// --- Settings ---

const QUALITIES = [[720, '720p'], [1080, '1080p'], [2160, '4K']];
let settingsIn = ''; // the language they were made in
if (IS_TV) {
  const wait = () => (byId('splash') ? setTimeout(wait, 400) : atRest(() => {
    if (!settingsIn) showSettings();
    if (!panel) [byId('sound').hidden, byId('friends').hidden, byId('settings').hidden] = [true, true, false]; // laid out already when it is opened
    atRest(makeIdeas);
  }));
  setTimeout(wait, 3000);
}
function showSettings() {
  settingsIn = saved.language;
  byId('version').textContent = version && `EasyTube ${version}`;
  byId('help').hidden = !isOpen('settings');
  byId('language').replaceChildren(
    ...[['he', 'עברית'], ['en', 'EN']].map(([language, label]) => {
      const button = h('button', { type: 'button', lang: language, 'aria-pressed': language === saved.language }, label);
      button.addEventListener('click', () => setLanguage(language));
      return button;
    })
  );
  byId('quality').replaceChildren(
    ...QUALITIES.map(([quality, label]) => {
      const button = h('button', { type: 'button', 'aria-pressed': quality === saved.quality }, label);
      button.addEventListener('click', () => {
        save({ quality });
        order('quality', { to: quality });
        showSettings();
        toast(t('האיכות תשתנה מהשיר הבא'));
      });
      return button;
    })
  );
  byId('breathe').checked = saved.breathe;
  byId('skipping').checked = saved.skipping;
  byId('offering').checked = saved.offers;
  byId('closing').replaceChildren(
    ...[[true, 'ליד השעון', 'המוזיקה ממשיכה, והאפליקציה מחכה ליד השעון'], [false, 'סגירה מלאה', 'המוזיקה נעצרת והאפליקציה נסגרת']].map(([keepsRunning, label, help]) => {
      const button = h('button', { type: 'button', title: t(help), 'aria-pressed': keepsRunning === saved.keepsRunning }, t(label));
      button.addEventListener('click', () => {
        save({ keepsRunning });
        updateTray();
        showSettings();
        toast(t(help));
      });
      return button;
    })
  );
  byId('key-next').textContent = isEnglish ? '→' : '←';
  byId('key-back').textContent = isEnglish ? '←' : '→';
  byId('key-type').textContent = isEnglish ? 'A–Z' : 'א–ת';
  showStatus();
  showAccount();
}
function setLanguage(language) {
  save({ language });
  useLanguage(language);
  if (panel) byId('panel-title').textContent = t(PANELS[panel]);
  showFriends();
  showUs();
  showPresets();
  showDevices();
  setDevicesOpen(false);
  showSettings();
  showAbout(words);
  if (words === 'looking') showLines('none', [t('מחפש את המילים…')]);
  setKind(kind, true);
  if (view === 'library') showLibrary();
  if (view === 'search' && isIdeas()) showIdeas();
  if (!IS_TV) nameSwap();
  if (view === 'home') showHome();
  origin.isOld = true; // written in the other language
  showReturn();
  updateTray();
  showNext();
  fitTitle();
  active = -2;
  followLyrics();
}

byId('breathe').addEventListener('change', ({ target }) => {
  save({ breathe: target.checked });
  sendSound();
  breathe();
  showSettings();
});
byId('rows').addEventListener('scroll', () => (movedAt = performance.now()), { capture: true, passive: true }); // also a row that moves sideways
byId('offering').addEventListener('change', ({ target }) => {
  save({ offers: target.checked });
  showOffers();
});
byId('skipping').addEventListener('change', ({ target }) => {
  save({ skipping: target.checked });
  showSettings();
});
let version = '';
bridge.version().then((number) => {
  version = number;
  showSettings();
});

function forget() {
  const { recent, places } = saved;
  if (!recent.length) return;
  save({ recent: [], places: [] });
  showSettings();
  toast(t('הרשימה נוקתה'), t('ביטול'), () => {
    save({ recent, places });
    showSettings();
  });
}

// --- Messages ---

let toastTimer;
function toast(text, label, run, time = 5000) {
  const button = label && h('button', { type: 'button' }, label);
  button?.addEventListener('click', () => {
    run();
    byId('toast').hidden = true;
  });
  byId('toast').replaceChildren(h('span', {}, text), ...(button ? [button] : []));
  byId('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (byId('toast').hidden = true), time);
}

// --- Big screen and small player ---

let quietTimer;
function wake() {
  classList.remove('quiet');
  clearTimeout(quietTimer);
  if (classList.contains('big')) quietTimer = setTimeout(() => classList.add('quiet'), 2600);
}
// On the big screen the buttons leave at once, so what was put down is seen in its place.
let restedAt = 0;
function rest() {
  if (!classList.contains('big')) return;
  clearTimeout(quietTimer);
  restedAt = performance.now();
  classList.add('quiet');
}
let wantsBig = false;
const isBig = () => wantsBig;
const isMini = () => classList.contains('mini');
const pause = (time) => new Promise((done) => setTimeout(done, time));

// The size of the window changes behind a short dark moment, and everything in it takes its
// new place there too. Nobody sees the steps in between, and the music doesn't notice.
async function setBig(on, atOnce) {
  if (on === wantsBig || (on && !current())) return;
  wantsBig = on;
  if (on) know('big');
  if (on) goTo('now');
  noteChange(on);
  if (atOnce) {
    bridge.window('big', on);
    return placeBig();
  }
  classList.add('veiled');
  await pause(130);
  if (on !== wantsBig) return;
  bridge.window('big', on);
  const until = Date.now() + 700;
  while (Date.now() < until && false) await pause(16);
  if (on !== wantsBig) return;
  placeBig();
}
function placeBig() {
  classList.toggle('big', wantsBig);
  showAside();
  wake();
  wantLight();
  requestAnimationFrame(() => requestAnimationFrame(() => classList.remove('veiled')));
}
bridge.onBig((on) => !on && wantsBig && classList.contains('big') && setBig(false, true));

// Measures the four seconds after a change, so that a stall on some computer can be found.
function noteChange(on) {
  const startedAt = performance.now();
  const gaps = [];
  let last = startedAt;
  const from = state.time;
  order('watch', { time: 4000 });
  (function look(now) {
    if (now - last > 40) gaps.push([Math.round(last - startedAt), Math.round(now - last)]);
    last = Math.max(last, now);
    if (now - startedAt < 4000) return requestAnimationFrame(look);
    watched = (video) =>
      bridge.note({ at: new Date().toLocaleString('he'), version, on, ours: gaps, video, song: Number((state.time - from).toFixed(1)), isPlaying: state.isPlaying });
  })(startedAt);
}
let watched = null;
function setMini(on) {
  if (on && !current()) return;
  setBig(false, true);
  if (on) goTo('now');
  setPanel('');
  if (on) know('mini');
  classList.toggle('mini', on);
  bridge.window('mini', on);
}
// One click stops or plays, two open the big screen.
let clickTimer;
function clickScreen() {
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    return setBig(!isBig());
  }
  clickTimer = setTimeout(() => {
    clickTimer = null;
    toggle();
  }, 230);
}

byId('stage').addEventListener('click', clickScreen); // on the big screen no picture lies over it

// --- Buttons and keys ---

const actions = {
  play: toggle,
  whose: openWhose,
  heroWhose: openWhose,
  next: () => step(1),
  back: () => step(-1),
  like,
  keep: () => openKeeper(current()),
  dislike: () => current() && dislike(),
  share: () => share(),
  sing: () => setSing(!saved.sing),
  subs: () => setSubs(!saved.subs),
  sound: () => (isOpen('sound') ? leavePanel() : setPanel('sound')),
  settings: () => (isOpen('settings') ? leavePanel() : setPanel('settings')),
  friends: () => (isOpen('friends') ? leavePanel() : setPanel('friends')),
  leaveRoom,
  closePanel: leavePanel,
  keys: () => {
    byId('keys').hidden = !byId('keys').hidden;
    byId('help').setAttribute('aria-expanded', !byId('keys').hidden);
    byId('keys').scrollIntoView({ block: 'nearest' });
  },
  otherDevice: () => {
    setPanel('sound');
    setDevicesOpen(true);
  },
  mute,
  forget,
  tips: againTips,
  account: () => (account.isConnected && !isConnecting ? disconnectAccount() : connectAccount()),
  openSong: () => wasDockMoved || goTo('now'),
  swapDock,
  return: goBack,
  closeDock,
  playHero: () => hero && playFromHome(hero),
  againHome: () => showHome(),
  wordsSooner: () => shiftWords(-0.2),
  wordsLater: () => shiftWords(0.2),
  wordsAgain: () => {
    const { [current().id]: _, ...moves } = saved.moves;
    save({ moves });
    useWords('untimed', lines);
    if (saved.subs) subs = { id: '', cues: [] };
  },
  big: () => setBig(!isBig()),
  mini: () => setMini(!isMini()),
  minimize: () => bridge.window('minimize'),
  maximize: () => bridge.window('maximize'),
  close: () => bridge.window('close'),
};
// A click anywhere outside the panel closes it, and does nothing else. A button outside does
// its own work too, and the lines of the song and of the volume leave the panel open.
document.addEventListener('click', (event) => {
  const { target } = event;
  if (!panel || target.closest('#panel, #sheet, #toast, #ask, #tip, #tour, #lost, .win, input, [data-do=sound]')) return;
  if (target.closest('button')) return setPanel('');
  event.stopPropagation();
  const isFromElsewhere = panelPath.includes('place');
  setPanel('');
  if (isFromElsewhere) goBack();
}, true);
document.addEventListener('click', ({ target }) => {
  const button = target.closest('[data-do]');
  if (button) actions[button.dataset.do]();
});
document.querySelector('nav').addEventListener('click', ({ target }) => {
  const button = target.closest('button');
  if (button?.dataset.view) button.dataset.shelf ? openShelf(button.dataset.shelf) : goTo(button.dataset.view);
});
byId('seek').addEventListener('input', ({ target }) => {
  target.style.setProperty('--fill', `${(target.value / target.max) * 100}%`);
  byId('passed').textContent = clock(target.value);
});
byId('seek').addEventListener('change', ({ target }) => seek(Number(target.value)));
byId('volume').addEventListener('input', ({ target }) => setVolume(Number(target.value), true));
byId('lines').addEventListener('click', ({ target }) => {
  const at = [...byId('lines').children].indexOf(target);
  if (untimed[at]) {
    const { time } = untimed[at];
    useWords('timed', untimed);
    return moveWords(Math.round((exactTime() - time - 0.3) * 10) / 10); // the hand comes a little after the ear
  }
  const line = lines[at];
  if (line) seek(line.time + shift());
});
byId('query').addEventListener('input', ask);
document.addEventListener('pointermove', () => performance.now() - restedAt > 700 && wake());

// After the mouse, the keys belong to the song again. Otherwise the space bar would press the
// last button once more. Those who move with the Tab key keep their place.
document.addEventListener('pointerup', () => {
  setTimeout(() => !document.activeElement?.matches('input[type=text], #sheet *') && document.activeElement?.blur());
});
byId('upnext').addEventListener('click', () => {
  shownList = QUEUE;
  goTo('library');
});

// Backspace and the button on the side of the mouse
function stepOut() {
  if (isSheetOpen()) closeSheet();
  else if (panel) leavePanel();
  else if (isBig()) setBig(false);
  else if (view === 'now' && !isMini()) goBack();
  else if (view === 'search') closePage();
}
document.addEventListener('mouseup', (event) => {
  if (event.button !== 3) return;
  event.preventDefault();
  stepOut();
});

// The arrows move in the song. One after the other they add up, also before the player has moved.
let jump = { to: 0, at: 0, id: '' };
function jumpBy(seconds, isHeld) {
  if (!isStarted || !state.length || isOnAir()) return;
  const now = performance.now();
  if (isHeld && now - jump.at < 90) return;
  const from = jump.id === current().id && now - jump.at < 900 ? jump.to : exactTime();
  know('arrows');
  jump = { to: Math.max(0, Math.min(state.length - 2, from + seconds)), at: now, id: current().id };
  seek(jump.to);
  flash(clock(jump.to));
  wake();
}

// The wheel goes from song to song, except over something that scrolls, and over the volume.
// One turn is one song, however long it rolls on. Whoever turned it by mistake and comes back
// is again in the middle of the song.
let roll = { at: 0, steppedAt: 0, sum: 0, isUsed: false, isOurs: false };
let leftSong = { id: '', time: 0, at: 0 };
document.addEventListener('wheel', (event) => {
  const now = event.timeStamp; // when it was turned, also if the page was busy then
  const isNew = now - roll.at > 160 || (roll.sum && Math.sign(roll.sum) !== Math.sign(event.deltaY));
  if (isNew) roll = { ...roll, sum: 0, isUsed: false, isOurs: view === 'now' }; // it may have begun in a list
  roll.at = now;
  if (view !== 'now' || !current() || event.ctrlKey || !event.deltaY || event.target.closest('#panel, #lyrics.plain')) return;
  if (event.target.closest('.volume')) return setVolume(saved.volume - Math.sign(event.deltaY) * 3);
  roll.sum += event.deltaY;
  if (!roll.isOurs || Math.abs(roll.sum) < 40 || now - roll.steppedAt < (roll.isUsed ? 500 : 250)) return;
  if (roll.isUsed && Math.abs(event.deltaY) < 80) return; // a touchpad glides on by itself
  roll = { at: now, steppedAt: now, sum: 0, isUsed: true, isOurs: true };
  rollTo(index + Math.sign(event.deltaY));
}, { passive: true });
function rollTo(at) {
  if (!queue[at]) return;
  know('wheel');
  const { id } = current();
  const { time } = state;
  const [last, ...before] = saved.recent;
  if (isStarted && Date.now() - startedAt < 4000 && last?.id === id) save({ recent: before }); // only passed by
  const isBack = queue[at].id === leftSong.id && Date.now() - leftSong.at < 20_000;
  playAt(at, isBack ? leftSong.time : undefined);
  leftSong = { id, time, at: Date.now() };
  wake();
}

document.addEventListener('keydown', (event) => {
  const { key, target } = event;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (isSheetOpen()) return key === 'Escape' && closeSheet();
  if (key === 'Escape') {
    if (isMini()) return setMini(false);
    if (isBig()) return setBig(false);
    if (panel) return leavePanel();
    if (view === 'search' && pages.length) return closePage();
    return view === 'now' ? setSing(false) : goTo('now');
  }
  if (view === 'search' && pages.length && target !== byId('query')) {
    if (target.closest('button') && key === 'Enter') return;
    if (key === 'ArrowDown' || key === 'ArrowUp') byId('page').scrollBy({ top: key === 'ArrowDown' ? 160 : -160, behavior: 'smooth' });
    else if (key === 'Enter') document.querySelector('#page .main')?.click();
    else if (key === 'Backspace') closePage();
    else if (/^[\p{L}\p{N}]$/u.test(key)) {
      byId('query').value = '';
      return byId('query').focus(); // the letter itself lands in the field, and closes the page
    } else return;
    return event.preventDefault();
  }
  if (view === 'search') {
    // Above the first song stands the artist.
    const isAtWho = byId('who').classList.contains('at');
    if (who && ((key === 'ArrowUp' && !picked) || (isAtWho && (key === 'ArrowDown' || key === 'Enter')))) {
      event.preventDefault();
      byId('who').classList.toggle('at', key === 'ArrowUp');
      byId('results').classList.toggle('waits', key === 'ArrowUp');
      return key === 'Enter' && openPage(who);
    }
    if (isIdeas() && !byId('query').value && key.startsWith('Arrow')) {
      event.preventDefault();
      const next = isEnglish ? 'ArrowRight' : 'ArrowLeft';
      pickIdea(picked + (key === 'ArrowDown' ? inRow() : key === 'ArrowUp' ? -inRow() : key === next ? 1 : -1));
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      pick(picked + (key === 'ArrowDown' ? 1 : -1));
    }
    if (key === 'Enter' && target === byId('query')) {
      const isAnswer = byId('query').value.trim() === asked || !byId('query').value.trim();
      if (event.shiftKey) return isAnswer && found[picked] && !found[picked].page && addSong(found[picked], true);
      if (isAnswer) choose(picked);
      else playWhenFound = true;
      if (!found.length) playWhenFound = true;
    }
    return;
  }
  if (target.matches('input')) return;
  if (view === 'home' && (key.startsWith('Arrow') || (key === 'Enter' && !target.closest('button')))) {
    event.preventDefault();
    return homeKey(key);
  }
  if (key === ' ') {
    if (target.closest('button')) return;
    event.preventDefault();
    toggle();
    wake();
  } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const way = (key === 'ArrowRight') === isEnglish ? 1 : -1; // as the line under the song runs
    if (!event.shiftKey) jumpBy(way * 5, event.repeat);
    else if (!event.repeat) step(way);
  }
  else if (key === 'ArrowUp') setVolume(saved.volume + 5);
  else if (key === 'ArrowDown') setVolume(saved.volume - 5);
  else if (key === 'Backspace') {
    event.preventDefault(); // it would delete the search that comes back
    stepOut();
  }
  else if (/^[\p{L}\p{N}]$/u.test(key) && !isMini()) {
    setBig(false);
    byId('query').value = '';
    know('type');
    goTo('search'); // the letter itself lands in the field
  }
});

// --- Start ---


state = { ...state, time: saved.time, length: current()?.length ?? 0 };
setLanguage(saved.language);
setSing(saved.sing);
canHoldSubs();
setSubs(saved.subs);
if (!IS_TV) {
  classList.toggle('floating', Boolean(saved.isFloating));
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'pointerleave']) byId('way').addEventListener(type, pointWay);
  canMoveDock();
  nameSwap();
}
setVolume(saved.volume, true);
byId('panel').toggleAttribute(IS_TV ? 'data-off' : 'inert', true);
goTo('home');
showPresets();
showDevices();
showSong();
startStatus();
startPages();
startTips();
bridge.google('state').then(({ answer }) => {
  account = answer;
  showAccount();
});

// A new version is in place and waits for a restart. The song goes on from the same second.
bridge.onUpdate((kind) => {
  if (kind === 'file') return toast(t('יש גרסה חדשה'), t('להורדה'), () => bridge.download(), 20_000);
  const renew = () => {
    if (isStarted) save({ time: state.time });
    bridge.restart();
  };
  if (IS_TV) return offerNew(renew); // tv/remote.js
  toast(t('יש גרסה חדשה'), t('להפעיל עכשיו'), renew, 20_000);
});
bridge.onLink(openLink);
bridge.asked().then(openLink);
startTogether();
bridge.alive();

;
// The remote. Everything the mouse does on the computer, with four arrows, OK and Back.
// The pointer of the Magic Remote is a mouse, and works as there.

const BACK = 461;
const MEDIA = { 415: 'play', 19: 'pause', 10252: 'toggle', 413: 'stop', 417: 'forward', 412: 'rewind', 425: 'next', 424: 'previous', 33: 'next', 34: 'previous' };
const COLORS = { 403: 'like', 404: 'sing', 405: 'subs', 406: 'big' };
const typing = () => document.activeElement === byId('query') || document.activeElement?.matches?.('#mine input, #sheet input');
const focused = () => {
  const at = document.activeElement && document.activeElement !== document.body && document.activeElement.closest('#app') ? document.activeElement : null;
  if (at?.closest('[data-off]')) return null;
  return panel && at && !at.closest('#panel, #ask') && !isSheetOpen() ? null : at; // an open panel has the arrows
};

const isSeen = (element) => {
  if (element.disabled || element.closest('[inert], [hidden], [data-off]')) return false;
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== 'hidden';
};
const STOPS = 'button, input[type="checkbox"], #mine input, #songs li[data-id], #page li[data-id], #sheet input, #volume, #seek';
function places() {
  const where = isSheetOpen() ? ['#sheet'] : panel ? ['#ask', '#panel'] : ['#ask', '#toast', '#lost', 'nav', 'header > .win:last-of-type', '#return', `#${view}`, '#dock'];
  return where.flatMap((place) => [...document.querySelectorAll(place)]).flatMap((place) => [...(place.matches('button') ? [place] : []), ...place.querySelectorAll(STOPS)]);
}
const stops = () => places().filter(isSeen);
// Where one stood in the library, or on the page of an artist. Back from the song, the remote is there again.
let marked = null;
function backToMark(isAgain) {
  if (focused() || !marked || panel || isSheetOpen()) return;
  if (view !== 'library' && !(view === 'search' && pages.length)) return;
  const place = byId(view === 'library' ? 'library' : 'page');
  const id = marked.closest('[data-id]')?.dataset.id;
  // The list may have been made again since
  const there = place.contains(marked) ? marked : id && place.querySelector(`li[data-id="${CSS.escape(id)}"]`);
  if (there && isSeen(there)) focusOn(there);
  if (!isAgain) setTimeout(backToMark, 350, true); // the library is brought up to date a moment later
}
function focusOn(element) {
  if (!element) return false;
  if (element.tabIndex < 0) element.tabIndex = -1;
  if (!panel && !isSheetOpen() && element.closest('#library, #page')) marked = element;
  element.focus({ preventScroll: true, focusVisible: true });
  element.scrollIntoView({ block: element.closest('#panel') ? 'center' : 'nearest', inline: 'nearest', behavior: 'smooth' });
  return true;
}

// The nearest one on that side. What stands straight ahead comes before what is off to the side.
function nearest(from, way) {
  const isAcross = way === 'left' || way === 'right';
  let best = null;
  let least = Infinity;
  for (const element of places()) {
    if (element === document.activeElement) continue;
    const to = element.getBoundingClientRect();
    if (!to.width) continue;
    const ahead = { left: from.left - to.right, right: to.left - from.right, up: from.top - to.bottom, down: to.top - from.bottom }[way];
    if (ahead < -8) continue;
    const aside = isAcross ? Math.max(0, to.top - from.bottom, from.top - to.bottom) : Math.max(0, to.left - from.right, from.left - to.right);
    const off = isAcross ? Math.abs(to.top + to.height / 2 - from.top - from.height / 2) : Math.abs(to.left + to.width / 2 - from.left - from.width / 2);
    const far = Math.max(0, ahead) + aside * 3 + off * 0.25;
    if (far < least && isSeen(element)) [best, least] = [element, far]; // whether it is seen takes longest to ask
  }
  return best;
}
function move(way) {
  const at = focused();
  if (!at) return focusOn(panel || isSheetOpen() ? stops()[0] : null);
  // In a list the neighbour is known, however long it is.
  const row = at.closest('#songs li[data-id], .tracks li[data-id]');
  if (row && (way === 'up' || way === 'down')) {
    if (way === 'down' && !row.nextElementSibling && row.closest('#songs')) byId('songs').more?.(true);
    const next = way === 'up' ? row.previousElementSibling : row.nextElementSibling;
    if (next?.matches('li[data-id]')) return focusOn(next);
  }
  if (row === at && way !== endSide() && row.closest('#songs') && (way === 'left' || way === 'right')) return focusOn(document.querySelector('#lists [aria-pressed="true"]') ?? document.querySelector('#lists button'));
  if (row === at && way === endSide()) {
    fillExtras(row);
    return focusOn(row.querySelector('.extras button'));
  }
  if (row && at !== row && way !== endSide() && !at.previousElementSibling) return focusOn(row);
  const next = nearest(at.getBoundingClientRect(), way);
  if (at.closest('header') && (way === 'left' || way === 'right') && !next?.closest('header, #return')) return true; // the tabs end here
  if (at.closest('#kinds') && (way === 'left' || way === 'right') && !next?.closest('#kinds')) return true; // and so do the kinds
  return focusOn(next);
}
const endSide = () => (isEnglish ? 'right' : 'left');
// A question that is on the screen comes before the tabs.
const toTabs = () => focusOn([...document.querySelectorAll('#ask button, #toast button')].find(isSeen) ?? document.querySelector('nav [aria-current]'));

// Above the first row stands the large picture: who made it, and under it the buttons.
function toHero() {
  showLater?.(); // the one that is pointed at, also right after a move
  return hero && byId('hero-artist').textContent ? focusOn(byId('hero-artist')) : toTabs();
}
function inHero(at, way) {
  const isName = at.id === 'hero-artist';
  if (way === 'up') return isName ? toTabs() : toHero();
  if (way === 'down') return isName ? focusOn(byId('hero-play')) : at.blur(); // back in the rows
  if (isName) return true;
  const all = [byId('hero-play'), ...document.querySelectorAll('#hero-extras button')].filter(isSeen);
  return focusOn(all[all.indexOf(at) + (way === endSide() ? 1 : -1)]);
}

// The small buttons of a row are made where the remote or its pointer stands (extras in ui/queue.js).
byId('app').addEventListener('focusin', ({ target }) => setTimeout(fillExtras, 60, target.closest('li')));
byId('app').addEventListener('pointerover', ({ target }) => fillExtras(target.closest('li')));

let restTimer;
function restLater() {
  clearTimeout(restTimer);
  restTimer = setTimeout(() => view === 'now' && !panel && focused()?.blur(), 7000);
}

// --- Every place in its own way ---

const arrows = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const PLACES = {
  // The rows of the home know the arrows already.
  home(key) {
    if (key === 'Enter') return answer(document.querySelector('#rows .card.at'), () => homeKey(key));
    if (key === 'ArrowUp' && pointed.row === 0) toHero();
    else homeKey(key);
  },
  now(key, way, isHeld) {
    if (key === 'Enter') return toggle();
    if (way === 'up') return toTabs();
    if (way === 'down') return focusOn(document.querySelector('#deck .play'));
    jumpBy((way === 'right') === isEnglish ? 10 : -10, isHeld);
  },
  search(key, way) {
    if (pages.length) return focusOn(document.querySelector('#page .main') ?? document.querySelector('#page .leave'));
    const step = isIdeas() ? inRow() : 1;
    const isAcross = way === 'left' || way === 'right';
    if (key === 'Enter') return found.length && answer(byId('results').querySelectorAll('[role=option]')[picked], () => choose(picked));
    if (way === 'up' && picked < step) return isIdeas() ? byId('query').focus() : focusOn(who ? byId('who') : document.querySelector('#kinds [aria-pressed=true]'));
    if (isIdeas()) pickIdea(picked + (isAcross ? (way === endSide() ? 1 : -1) : way === 'down' ? step : -step));
    else if (isAcross) {
      if (way !== endSide()) return;
      fillExtras(byId('results').children[picked]);
      focusOn(byId('results').children[picked]?.querySelector('.extras button'));
    }
    else pick(picked + (way === 'down' ? 1 : -1));
  },
  library: () => focusOn(document.querySelector('#songs li[data-id]') ?? document.querySelector('#lists button')),
};

// A held arrow repeats faster than a busy TV can follow. What waited too long is dropped, so nothing
// goes on moving after the finger is lifted.
let steppedAt = 0;
function isTooMuch({ repeat, timeStamp }) {
  if (repeat && (timeStamp - steppedAt < 90 || performance.now() - timeStamp > 160)) return true;
  steppedAt = timeStamp;
  return false;
}
// What takes long to open answers first: it gives way under the finger in the very next picture, and
// the work begins after that.
const HEAVY = 'nav button, .card, .tile, li, #lists > button, #mine button, [data-do="friends"], [data-do="settings"], [data-do="sound"], #return, #who, #artist, #hero-artist';
function answer(element, run) {
  element?.animate([{ scale: 1 }, { scale: 0.955, offset: 0.4 }, { scale: 1 }], { duration: 200, easing: 'ease-out' });
  requestAnimationFrame(() => setTimeout(run));
}
function press(event) {
  const { keyCode } = event;
  keyAt = pressedAt = performance.now();
  const key = event.key === 'Enter' || keyCode === 13 ? 'Enter' : ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'][keyCode - 37] ?? event.key;
  const way = arrows[key];
  if (way && !typing() && isTooMuch(event)) return true;
  wake();
  restLater();
  if (keyCode === BACK || key === 'GoBack' || key === 'Escape') return goOut();
  if (MEDIA[keyCode]) return media(MEDIA[keyCode]);
  if (COLORS[keyCode]) return current() && actions[COLORS[keyCode]]();
  if (typing()) {
    if (key === 'Enter' && isSheetOpen()) return document.querySelector('#sheet .main').click();
    if (way === 'down' || (key === 'Enter' && view === 'search')) {
      if (key === 'Enter' && !answered) playWhenFound = false;
      if (isSheetOpen()) return move('down');
      document.activeElement.blur();
      return view === 'library' && focusOn(document.querySelector('#mine li button') ?? document.querySelector('#songs li[data-id]'));
    }
    if (way === 'up') {
      if (isSheetOpen()) return move('up');
      document.activeElement.blur();
      return toTabs();
    }
    return false; // the letters belong to the field
  }
  const at = focused();
  if (key === 'Enter' && at?.matches('.line')) return at.id === 'seek' ? toggle() : mute();
  if (key === 'Enter' && at?.matches('header [data-do="settings"], header [data-do="friends"]')) {
    return answer(at, () => {
      at.click();
      // The remote is on the first thing in it at once
      if (panel) focusOn(stops().find((one) => one.closest(panel === 'friends' ? '#friends :is(.ask, .calm)' : '#panel .row') && one.getAttribute('aria-pressed') !== 'false')); // what is chosen already, so a second OK changes nothing
    });
  }
  if (key === 'Enter' && at) return at.matches(HEAVY) ? answer(at, () => at.click()) : at.click();
  // On a line, left and right move along it.
  if (at?.matches('.line') && (way === 'left' || way === 'right')) {
    const by = way === endSide() ? 1 : -1;
    return at.id === 'volume' ? setVolume(saved.volume + by * 5) : jumpBy(by * 10, event.repeat);
  }
  if (way && isSheetOpen()) return move(way);
  if (way && !panel && at?.closest('#hero')) return inHero(at, way);
  if (way && (at || panel)) {
    if (way === 'up' && !panel && at.closest('#toast, #ask')) return focusOn(document.querySelector('nav [aria-current]'));
    // Up once more from the tabs is the song under the lists, from every place. In it left and right go from button
    // to button, and up goes back to where one was.
    if (way === 'up' && !panel && at.closest('nav') && isBarSeen()) return focusOn(document.querySelector('#dock .play'));
    if (at?.closest('#dock')) {
      if (way === 'down') return true;
      if (way === 'up') return view === 'library' ? PLACES.library() : view === 'search' ? (pages.length ? PLACES.search(key, way) : at.blur()) : at.blur();
      const all = [...document.querySelectorAll('#dock button')].filter(isSeen);
      return focusOn(all[all.indexOf(at) + (way === endSide() ? 1 : -1)]);
    }
    // Down from the tabs goes back into the place itself.
    if (at?.closest('nav, header > .win, #return') && way === 'down' && !panel) {
      at.blur();
      if (view === 'search') return pages.length ? PLACES.search(key, way) : byId('query').focus();
      return view === 'library' ? PLACES.library() : view === 'now' ? PLACES.now('ArrowDown', 'down') : undefined;
    }
    // Above the results: the kinds, and the artist
    if (view === 'search' && at.closest('#kinds, #who') && (way === 'up' || way === 'down')) {
      const isKinds = at.closest('#kinds');
      if (way === 'up') return isKinds ? byId('query').focus() : focusOn(document.querySelector('#kinds [aria-pressed=true]'));
      return isKinds && who ? focusOn(byId('who')) : at.blur();
    }
    // Up and down out of the buttons under the song
    if (view === 'now' && !panel && at.closest('.controls') && way === 'up') return focusOn(byId('seek'));
    if (view === 'now' && !panel && at.id === 'seek') return focusOn(document.querySelector(way === 'up' ? '.feel button' : '#deck .play'));
    // Beside the buttons stands who made it, which opens their page
    if (view === 'now' && !panel && way !== endSide() && at.matches('.feel button:first-child') && (way === 'left' || way === 'right')) return focusOn(byId('artist'));
    if (view === 'now' && !panel && at.id === 'artist' && way === endSide()) return focusOn(document.querySelector('.feel button'));
    if (view === 'now' && !panel && at.closest('.feel, #artist') && way === 'up') return toTabs();
    if (view === 'now' && !panel && at.closest('.feel, #artist') && way === 'down') return focusOn(byId('seek'));
    if (view === 'now' && !panel && way === 'down' && at.closest('#deck')) return at.blur();
    if (view === 'search' && at.closest('#results') && (way !== endSide() || !at.nextElementSibling)) return at.blur();
    return move(way);
  }
  if (way || key === 'Enter') return PLACES[view](key, way, event.repeat);
  return false;
}
function media(what) {
  if (what === 'forward' || what === 'rewind') return jumpBy(what === 'forward' ? 10 : -10);
  if (what === 'next' || what === 'previous') return rollTo(index + (what === 'next' ? 1 : -1));
  if (what === 'toggle') toggle();
  else if (isStarted ? state.isPlaying !== (what === 'play') : what === 'play') toggle(true);
}

// A new version is there. The strip of the computer is made for a mouse and goes away; here it is a
// large button with the remote already on it. It doesn't come over a song that is watched, or under a
// finger that is pressing just now. One in the corner stays until it is used.
let pressedAt = 0;
function offerNew(renew) {
  if (!byId('renew')) document.querySelector('header > .win:last-of-type').prepend(h('button', { type: 'button', id: 'renew' }, h('span', {}, t('גרסה חדשה')), t('להפעיל עכשיו')));
  byId('renew').onclick = renew;
  // Nobody has to press it: it also happens by itself when the TV rests, or when one comes back to it.
  const isIdle = () => !state.isPlaying && !panel && !isSheetOpen() && !typing();
  setInterval(() => !document.hidden && performance.now() - Math.max(pressedAt, pointerAt) > 3 * 60_000 && (isIdle() || (!state.isPlaying && byId('offer'))) && renew(), 5000);
  document.addEventListener('visibilitychange', () => !document.hidden && !state.isPlaying && renew());
  const asking = setInterval(() => {
    const isBusy = (view === 'now' && state.isPlaying) || panel || isSheetOpen() || typing() || isBig() || document.hidden || byId('splash');
    if (isBusy || performance.now() - pressedAt < 2000) return;
    clearInterval(asking);
    const now = wordButton(t('להפעיל עכשיו'), renew, 'main');
    openSheet(t('יש גרסה חדשה'), h('p', {}, t('זה לוקח כמה שניות. מה ששמעת והרשימות שלך נשארים.')), h('div', { className: 'ends', id: 'offer' }, now, wordButton(t('לא עכשיו'), closeSheet)));
    focusOn(now);
  }, 500);
}

// A friend asks. The remote is on the answer, but not under a finger that is pressing something else just now.
function offerAnswer(yes) {
  const waits = setInterval(() => {
    if (!yes.isConnected) return clearInterval(waits);
    if (isSheetOpen() || typing() || performance.now() - pressedAt < 2500) return;
    clearInterval(waits);
    focusOn(yes);
  }, 300);
}

// One place back each time. From the home, a second time closes the app.
let askedToLeave = 0;
function goOut() {
  if (isSheetOpen()) return closeSheet();
  if (typing() || focused()?.closest('#dock, #hero')) return document.activeElement.blur(); // from the bar or the large picture back to where one was
  if (panel) {
    leavePanel();
    return backToMark();
  }
  if (isBig()) return setBig(false);
  if (view === 'now') {
    goBack();
    document.activeElement?.blur();
    return backToMark();
  }
  if (view === 'search' && pages.length) {
    closePage();
    return document.activeElement?.blur();
  }
  if (view !== 'home') return goTo('home');
  if (Date.now() - askedToLeave < 4000) return bridge.window('close');
  askedToLeave = Date.now();
  toast(t('עוד לחיצה אחת לסגירה. כפתור הבית שבשלט משאיר את EasyTube מוכן לפעם הבאה'));
}

// The page of YouTube turns every press of the pointer into an OK of its own. Then one press was two:
// play and stop at once, or two songs. Its keys are not real ones ("isTrusted"), and are not heard.
let hasRealKeys = false;
let pointerAt = -Infinity;
for (const type of ['pointerdown', 'pointerup']) window.addEventListener(type, () => (pointerAt = keyAt = performance.now()), true); // what is made in advance waits for the pointer too
window.addEventListener('pointermove', () => (pointerMovedAt = performance.now()), { capture: true, passive: true });
const isMadeUp = ({ isTrusted }) => !isTrusted && (hasRealKeys || performance.now() - pointerAt < 1500);
// A finger that stays on OK or Back for a moment sends it again and again. That is one press.
let downKey = 0;
let downAt = 0;
function isHeldKey({ type, keyCode, repeat, timeStamp }) {
  if (type === 'keyup') downKey = 0;
  if (type !== 'keydown' || (keyCode >= 37 && keyCode <= 40) || ['forward', 'rewind'].includes(MEDIA[keyCode]) || typing() && keyCode !== 13 && keyCode !== BACK) return false;
  const isAgain = repeat || (keyCode === downKey && timeStamp - downAt < 700);
  [downKey, downAt] = [keyCode, timeStamp];
  return isAgain;
}

// Nothing of the remote reaches the hidden page of YouTube.
for (const type of ['keydown', 'keyup', 'keypress']) {
  window.addEventListener(type, (event) => {
    event.stopImmediatePropagation();
    if (isMadeUp(event)) return event.preventDefault();
    hasRealKeys ||= event.isTrusted;
    if (isHeldKey(event)) return event.preventDefault();
    if (type === 'keydown' && press(event) !== false) event.preventDefault();
  }, true);
}
window.addEventListener('popstate', (event) => event.stopImmediatePropagation(), true);

// The pointer of the Magic Remote on the two lines: press anywhere and drag. The page of YouTube
// listens to the mouse too, so this comes before it.
let pulled = null; // the line that is held
function pull({ clientX }) {
  const { left, width } = pulled.getBoundingClientRect();
  const part = Math.max(0, Math.min(1, isEnglish ? (clientX - left) / width : (left + width - clientX) / width));
  if (pulled.id === 'volume') return setVolume(part * 100, true);
  pulled.value = part * pulled.max;
  pulled.style.setProperty('--fill', `${part * 100}%`);
  byId('passed').textContent = clock(pulled.value);
}
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mousemove', 'mouseup', 'click']) {
  window.addEventListener(type, (event) => {
    if (type === 'pointerdown') pulled = event.button ? null : event.target.closest?.('#volume, #seek') ?? null;
    if (!pulled) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (type === 'pointerdown' || type === 'pointermove') pull(event);
    if (type === 'pointerup' && pulled.id === 'seek') seek(Number(pulled.value));
    if (type === 'pointerup' || type === 'pointercancel') setTimeout(() => (pulled = null)); // the click after it is part of it
  }, true);
}
// The tabs and the settings open when the pointer goes down, and not when the finger is lifted. That is a
// tenth of a second sooner. The click that comes after it is the same press.
let openedBy = null;
window.addEventListener('pointerdown', ({ button, target }) => {
  openedBy = button ? null : target.closest?.('nav button, header [data-do="settings"], header [data-do="friends"]') ?? null;
  const place = openedBy;
  if (place) setTimeout(() => place.click());
}, true);
window.addEventListener('click', (event) => {
  if (!event.isTrusted || !openedBy) return;
  openedBy = null;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);
// The TV has its own volume, so the room starts with all of it.
if (!saved.isTvVolume) {
  save({ isTvVolume: true });
  setVolume(100, true);
}

// The wheel of the Magic Remote. The page of YouTube takes it away, so it is caught before. One notch
// is one press of an arrow: the row or the song below. While a song is seen it changes songs (ui/app.js).
let rolledAt = 0;
window.addEventListener('wheel', (event) => {
  if (view === 'now' && !panel && !isSheetOpen()) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  const { timeStamp, deltaY } = event;
  if (!deltaY || timeStamp - rolledAt < 90 || performance.now() - timeStamp > 300) return;
  rolledAt = timeStamp;
  keyAt = performance.now();
  const isDown = deltaY > 0;
  // What scrolls is scrolled, wherever the pointer stands
  const list = isSheetOpen() ? document.querySelector('#sheet ul') : panel ? byId('panel') : view === 'library' ? event.target.closest?.('#mine ul') ?? byId('songs') : view === 'search' ? (pages.length ? byId('page') : byId('results')) : null;
  if (list) return list.scrollBy({ top: isDown ? 190 : -190, behavior: 'smooth' });
  if (isSheetOpen()) return;
  if (view === 'home') {
    const rows = cardRows();
    if (!isDown && !pointed.row) return moveRows(0);
    if (rows.length) homeKey(isDown ? 'ArrowDown' : 'ArrowUp');
  }
}, { capture: true, passive: false });

// How smoothly the room runs on this very TV. It moves through the places by itself for some
// seconds, and shows numbers that can be photographed. Nothing is sent anywhere.

// How long songs took to begin since the app was opened, and every stop to load in the middle
const loading = { askedAt: 0, stoppedAt: 0, starts: [], stops: [] };
document.addEventListener('hadar-do', ({ detail }) => {
  if (JSON.parse(detail).type === 'play') Object.assign(loading, { askedAt: performance.now(), stoppedAt: 0 });
});
document.addEventListener('waiting', ({ target }) => target.closest?.('#tv-player') && !loading.askedAt && (loading.stoppedAt ||= performance.now()), true);
document.addEventListener('playing', ({ target }) => {
  if (!target.closest?.('#tv-player')) return;
  if (loading.askedAt) loading.starts.push(performance.now() - loading.askedAt);
  else if (loading.stoppedAt) loading.stops.push(performance.now() - loading.stoppedAt);
  loading.askedAt = loading.stoppedAt = 0;
}, true);

// From every press of the remote until the picture on the screen changed
const answers = [];
const nameOfPlace = (target) => {
  const place = target?.closest?.('button, li, [id]');
  return place?.dataset.do ?? place?.dataset.view ?? place?.dataset.kind ?? (place?.id || place?.className.split(' ')[0]) ?? '';
};
try {
  new PerformanceObserver((list) => {
    for (const { name, duration, target } of list.getEntries()) if (name === 'keydown' || name === 'click') answers.push({ duration, on: nameOfPlace(target) });
    answers.splice(0, answers.length - 400);
  }).observe({ type: 'event', durationThreshold: 16, buffered: true });
} catch {
  // An older TV doesn't tell.
}

let isChecking = false;
async function checkSpeed() {
  if (isChecking) return;
  isChecking = true;
  const pressed = [...answers].sort((a, b) => a.duration - b.duration); // what was pressed until now, and not by this check
  // The check presses too, always the same, so two photos can be compared.
  const own = [];
  const pressing = async (name, run) => {
    const startedAt = performance.now();
    keyAt = startedAt; // as a press does it: what is made in advance waits then
    run();
    await new Promise((done) => requestAnimationFrame(() => setTimeout(done))); // the picture is made
    own.push([performance.now() - startedAt, name]);
  };
  const rest = (time) => new Promise((done) => setTimeout(done, time));
  const results = [];
  const measure = async (name, moves, time = 2400) => {
    const gaps = [];
    let last = performance.now();
    let isOn = true;
    requestAnimationFrame(function count(now) {
      gaps.push(now - last);
      last = now;
      if (isOn) requestAnimationFrame(count);
    });
    const startedAt = performance.now();
    await moves?.();
    await rest(Math.max(0, time - (performance.now() - startedAt)));
    isOn = false;
    const seconds = (performance.now() - startedAt) / 1000;
    results.push([name, Math.round(gaps.length / seconds), Math.round(Math.max(...gaps.slice(1)))]);
  };
  const from = view;
  setPanel('');
  goTo('home');
  await rest(900);
  await measure('בית, בלי תנועה');
  await measure('בית, מעבר בין שירים', async () => {
    for (const key of ['ArrowDown', 'ArrowLeft', 'ArrowLeft', 'ArrowLeft', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowUp']) {
      await pressing('בית', () => homeKey(key));
      await rest(260);
    }
  });
  const go = (place, name) => pressing(name, () => goTo(place));
  if (current()) {
    goTo('now');
    await rest(1200);
    await measure('מסך השיר');
    await measure('משיר לבית', () => go('home', 'לבית'), 1100);
    await measure('מבית לשיר', () => go('now', 'לשיר'), 1100);
  }
  for (const [place, name] of [['library', 'ספרייה'], ['search', 'חיפוש'], ['home', 'לבית']]) {
    await go(place, name);
    await rest(500);
  }
  await pressing('הגדרות', () => setPanel('settings'));
  await rest(500);
  setPanel('');
  own.sort(([a], [b]) => a - b);
  goTo(from);
  const video = document.querySelector('#tv-player video');
  const { totalVideoFrames = 0, droppedVideoFrames = 0 } = video?.getVideoPlaybackQuality?.() ?? {};
  const chrome = /Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? '?';
  const model = /\(LG, ([^,]+),/.exec(navigator.userAgent)?.[1] ?? '?';
  const line = (...parts) => h('li', {}, ...parts.map((part) => h('span', { dir: 'auto' }, part)));
  const inSeconds = (ms) => `${(ms / 1000).toFixed(1)} שנ׳`;
  openSheet('בדיקת מהירות', h('ul', { className: 'speeds' },
    ...results.map(([name, pictures, longest]) => line(name, `${pictures} בשנייה`, `עצירה ${longest} ms`)),
    line('תגובה ללחיצה', `${Math.round(own[own.length >> 1][0])} ms בדרך כלל`, `האיטית ${Math.round(own.at(-1)[0])} ms · ${own.at(-1)[1]}`),
    line(`השלט עד עכשיו (${pressed.length})`, pressed.length > 4 ? `${Math.round(pressed[pressed.length >> 1].duration)} ms בדרך כלל` : 'מעט מדי לחיצות', pressed.length ? [`האיטית ${Math.round(pressed.at(-1).duration)} ms`, pressed.at(-1).on].filter(Boolean).join(' · ') : ''),
    ...(!loading.starts.length ? [line('שירים', 'עוד לא התחילו', 'נגן 3 ובדוק שוב')] : [line('התחלת שיר', `${inSeconds(loading.starts.reduce((sum, ms) => sum + ms, 0) / (loading.starts.length || 1))} בממוצע`, `הארוכה ${inSeconds(Math.max(0, ...loading.starts))}`),
    line('עצירות לטעינה', `${loading.stops.length} ב־${loading.starts.length} שירים`, `הארוכה ${inSeconds(Math.max(0, ...loading.stops))}`)]),
    line('וידאו', `${video?.videoWidth ?? 0}×${video?.videoHeight ?? 0}`, `נפלו ${droppedVideoFrames} מ־${totalVideoFrames}`),
    line(`EasyTube ${VERSION}`, model, `Chrome ${chrome}`),
    h('li', { className: 'about' }, h('span', { dir: 'ltr' }, `${navigator.userAgent.split(')').slice(-1)[0].trim().slice(0, 90)} ${/\(LG[^)]*\)/.exec(navigator.userAgent)?.[0] ?? ''}`))
  ), h('div', { className: 'ends' }, wordButton('סיום', closeSheet, 'main')));
  focusOn(document.querySelector('#sheet .main'));
  isChecking = false;
}
{
  const button = h('button', { type: 'button', id: 'speed' }, 'בדיקת מהירות');
  button.addEventListener('click', checkSpeed);
  byId('version').before(button);
}

// What the room asks for goes through the page of YouTube, so it waits until that is there.
const hello = () => document.dispatchEvent(new Event('selah-room'));
document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', hello) : hello();

}
// As soon as there is a place to draw on. The page of YouTube takes seconds more to load on a TV,
// and does so behind the opening.
if (document.body) openRoom();
else {
  const waiting = new MutationObserver(() => {
    if (!document.body) return;
    waiting.disconnect();
    openRoom();
  });
  waiting.observe(document, { childList: true, subtree: true });
}
})
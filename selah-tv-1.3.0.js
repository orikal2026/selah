(function (boot, policy) { // EasyTube 1.3.0 for LG TVs. Made by tools/tv/build.js
const VERSION = "1.3.0";
// Until the room is there, the screen is dark, and YouTube's own opening is not seen.
const dark = new CSSStyleSheet();
dark.replaceSync('html, body { background: #0b0c10 !important; } body > :not(#selah) { visibility: hidden !important; }');
document.adoptedStyleSheets = [...document.adoptedStyleSheets, dark];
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
        if (isSecond) changeEngine({ backupUntil: now + DAY });
      }
      retried = null;
    }

    if (!waitingFor || id !== waitingFor.id) return;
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
      player.loadVideoById(id);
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

  // --- Songs ---

  let continueFrom = JSON.parse(sessionStorage.getItem('hadar-at') ?? 'null'); // after a new page: { id, at }
  sessionStorage.removeItem('hadar-at');
  let wanted = null; // { id, at }
  let isMeantToPlay = false; // what the listener asked for last
  function load(id, at = 0) {
    wanted = { id, at };
    isMeantToPlay = true;
    hold(false);
    const player = getPlayer();
    if (player?.loadVideoById) player.loadVideoById({ videoId: id, startSeconds: at });
    else {
      setTimeout(() => wanted?.id === id && load(id, at), 300);
    }
  }

  const find = (data, name, found = []) => {
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) key === name ? found.push(value) : find(value, name, found);
    }
    return found;
  };
  async function ask(endpoint, request) {
    // A page that has just opened doesn't know yet how to ask.
    for (let i = 0; i < 60 && !askAsWeb(); i++) await new Promise((done) => setTimeout(done, 100));
    const response = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ context: askAsWeb(), ...request }), // may bring its own context
      signal: AbortSignal.timeout(10_000),
    });
    return response.json();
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

  const videosOf = async (query) => find(await ask('search', { query, params: ONLY_VIDEOS }), 'videoRenderer').map(toSong).filter(({ id, length }) => id && length);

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
  async function searchKind(text, kind) {
    if (kind === 'live') {
      const lists = await Promise.all([`${text} live`, `${text} ${isHebrew(text) ? 'הופעה חיה' : 'concert'}`].map(videosOf));
      const songs = new Map(lists.flatMap((list) => list.map((song, i) => [i, song])).sort(([a], [b]) => a - b).map(([, song]) => [song.id, song]));
      return [...songs.values()].filter(({ title }) => LIVE.test(title) && !NOT_THEM.test(title));
    }
    const items = find(await ask('search', { context: musicIn(text), query: text, params: KIND_PARAMS[kind] }), 'musicResponsiveListItemRenderer');
    if (kind === 'albums' || kind === 'artists') return items.map((item) => foundPage(kind.slice(0, -1), item)).filter(({ id }) => id);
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
  async function search({ text, purpose, kind = 'all' }) {
    if (kind !== 'all') return say('results', { text, kind, songs: await searchKind(text, kind).catch(() => null) });
    // The songs don't wait long for the artist.
    const artist = purpose ? null : artistNamed(text).catch(() => null);
    const songs = await videosOf(text).catch(() => null);
    say('results', { text, kind, songs, purpose, artist: songs && (await Promise.race([artist, new Promise((done) => setTimeout(() => done(null), 900))])) });
  }

  // --- The page of an artist, of an album, and of a longer list ---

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
    const queue = await ask('music/get_queue', { context, videoIds });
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
    list: async ({ id }, context) => ({ songs: (await listSongs(id, context)).filter((song) => song.id && song.length) }),
    grid: async ({ id, params }, context) => ({ albums: find(await ask('browse', { context, browseId: id, params }), 'musicTwoRowItemRenderer').map((item) => tileOf({ musicTwoRowItemRenderer: item })) }),
  };
  async function sayPage({ page, key, name = '', ...about }) {
    say('page', { key, ...(await PAGES[page](about, musicIn(name)).catch(() => ({ problem: true }))) });
  }
  async function mix(id, purpose) {
    const songs = await ask('next', { videoId: id, playlistId: `RD${id}` })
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
  const browse = (request) => ask('browse', { context: musicPage(), ...request });
  async function listSongs(id, context = musicPage()) {
    return find(await browse({ browseId: id, context }), 'musicResponsiveListItemRenderer').map((item) => {
      const [title = '', author = ''] = columnsOf(item);
      const length = secondsOf(textOf(find(item.fixedColumns, 'text')[0]) || '0');
      return musicSong({ id: item.playlistItemData?.videoId ?? find(item, 'videoId')[0], title, author, length });
    });
  }
  const genrePage = (params) => browse({ browseId: 'FEmusic_moods_and_genres_category', params });
  const HOME_ROWS = {
    list: ({ id }) => listSongs(id),
    // The clips of a genre come without their length, which another question answers.
    clips: async ({ id }) => {
      const cards = find(await genrePage(id), 'musicTwoRowItemRenderer');
      const videoIds = cards.map((card) => card.navigationEndpoint?.watchEndpoint?.videoId).filter(Boolean);
      const queue = await ask('music/get_queue', { context: musicPage(), videoIds });
      return find(queue, 'playlistPanelVideoRenderer').map((item) => musicSong(toSong({ ...item, ownerText: item.shortBylineText })));
    },
    mood: async ({ id }) => {
      const lists = find(await genrePage(id), 'browseId').filter((name) => String(name).startsWith('VLRDCLAK'));
      return listSongs(lists[0]);
    },
    mix: async ({ id }) =>
      find(await ask('next', { videoId: id, playlistId: `RD${id}` }), 'playlistPanelVideoRenderer').map(toSong).filter((song) => song.id !== id),
    // Only what the artists put up themselves in the last month
    new: async ({ artists }) => {
      const found = await Promise.all(artists.map(async (artist) => {
        const videos = find(await ask('search', { query: artist, params: 'EgQIBBAB' }), 'videoRenderer').map(toSong);
        return videos.filter(({ author, length }) => length > 90 && length < 600 && LyricsText.similar(author, artist)).slice(0, 4);
      }));
      return found.flatMap((songs, i) => songs.map((song, at) => [at * 10 + i, song])).sort(([a], [b]) => a - b).map(([, song]) => song);
    },
  };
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
  let limiter = null; // false when the page doesn't let it run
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
    if (!video || (video.paused && connected !== video) || (!active && !live && !context && !needsRoom())) return;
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
    play: ({ id, at }) => load(id, at),
    toggle: () => {
      hold(false);
      isMeantToPlay = Boolean(getVideo()?.paused);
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
    mix: ({ id, purpose }) => mix(id, purpose),
    words: sayWords,
    subtitles: saySubtitles,
    row: sayRow,
    playlist: sayPlaylist,
    quality: ({ to }) => setQuality(to),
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
  let bars = 0; // measured below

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
      applyVolume();
      applySound();
      if (device) useDevice();
    }
    if (handleAd(video)) return;
    if (continueFrom && video.currentTime > 0) {
      if (continueFrom.id === id && continueFrom.at > 2) player.seekTo(continueFrom.at, true);
      continueFrom = null;
    }

    watchSound(video);

    const response = player.getPlayerResponse?.();
    readLoudness(response, id);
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
    if (isPlaying) lastTime = video.currentTime;
    say('state', {
      id,
      title,
      author,
      time: video.currentTime,
      at: performance.timeOrigin + performance.now(),
      rate: video.playbackRate,
      // Our sound chain is heard a little later than the picture is seen.
      delay: connected === video && context.state === 'running' ? Math.min(0.4, (context.baseLatency || 0) + (context.outputLatency || 0)) : 0,
      length: video.duration || 0,
      isPlaying,
      isReady: video.readyState > 2 && video.currentTime > 0.05,
      bars,
      isLost: isLost || isSilent || (status === 'OK' && failedSince > 0 && failedSince !== Infinity),
    });
  }
  setInterval(look, 200);

  // Black bars above and below the picture, as a part of its height. A dark scene looks like
  // bars too, so the smallest of the last looks counts.
  // The browser makes these small copies on the side, so even a 4K picture costs nothing here.
  const smallCopy = async (video, width, height, cutAway = 0) => {
    const { videoWidth, videoHeight } = video;
    const top = videoHeight * cutAway;
    const copy = await createImageBitmap(video, 0, top, videoWidth, videoHeight - 2 * top, {
      resizeWidth: width, resizeHeight: height, resizeQuality: 'low',
    });
    const paint = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    paint.drawImage(copy, 0, 0);
    copy.close();
    return paint.getImageData(0, 0, width, height).data;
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
  }
  setInterval(() => {
    const video = getVideo();
    if (video && !video.paused && video.readyState > 1 && !document.hidden) measureBars(video).catch(() => {});
  }, 500);

  // A tiny copy of the picture, to light the room with.
  let isLightWanted = true; // in the big screen there is no room to light
  let isCopying = false;
  orders.light = ({ isWanted }) => (isLightWanted = isWanted);
  setInterval(async () => {
    const video = getVideo();
    if (!isLightWanted || isCopying || !video || video.paused || video.readyState < 2 || document.hidden || getPlayer()?.classList.contains('ad-showing')) return;
    isCopying = true;
    const data = await smallCopy(video, 32, 18, bars).catch(() => null);
    isCopying = false;
    if (data?.some((value, i) => i % 4 < 3 && value > 6)) say('light', { pixels: btoa(String.fromCharCode(...data)) });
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
    alive: boot.isAlive,
    restart: boot.restart,
    onUpdate: (run) => boot.onUpdate(() => (document.hidden ? boot.restart() : run('ready'))), // when nobody looks, right away
  };
})();

function openRoom() {
document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: "https://fonts.googleapis.com/css2?family=Noto+Sans+Hebrew:wdth,wght@62.5..100,300..900&display=swap" }));
document.head.append(Object.assign(document.createElement('style'), { textContent: "/* A dark room lit by the song. Every color comes from one hue: that of the picture. */\n@property --hue { syntax: '<number>'; inherits: true; initial-value: 40; }\n:root {\n  --hue: 40;\n  --room: oklch(0.15 0.03 var(--hue));\n  --raised: oklch(0.27 0.045 var(--hue));\n  --lifted: oklch(0.36 0.06 var(--hue));\n  --light: oklch(0.85 0.14 var(--hue));\n  --on-light: oklch(0.2 0.05 var(--hue));\n  --text: oklch(0.975 0.01 var(--hue));\n  --soft: oklch(0.82 0.035 var(--hue));\n  --move: 0.7s cubic-bezier(0.25, 0.9, 0.25, 1);\n  --screen: min(66vw, calc((100vh - 495px) * 16 / 9));\n  --text-side: right; /* also for a name in the other language */\n  --panel: min(38vw, 660px);\n  --deck: max(var(--screen), min(930px, calc(100vw - 60px)));\n  --peek: clamp(315px, 19vw, 450px); /* the small window in the corner */\n  --side: 1; /* the side the room is read from: 1 is right, -1 is left */\n  color-scheme: dark;\n  transition: --hue 1s;\n}\n.steady { transition: none; }\n[dir='ltr'] { --side: -1; --text-side: left; }\n* { box-sizing: border-box; min-width: 0; }\n#selah { overflow: hidden; background: #000; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', 'Segoe UI', sans-serif; user-select: none; }\nbutton, input { font: inherit; color: inherit; }\nbutton { padding: 0; border: 0; background: none; cursor: pointer; }\nh1, h2, p, ul { margin: 0; padding: 0; list-style: none; }\ncanvas { display: block; }\nsvg { display: block; width: 36px; height: 36px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }\n:focus-visible { outline: 3px solid var(--text); outline-offset: 4.5px; }\n[hidden] { display: none !important; }\n\n/* --- The opening (ui/intro.js). The app is already working behind it. --- */\n#splash, #splash-light { position: fixed; z-index: 99; inset: 0; overflow: hidden; pointer-events: none; }\n#splash { background: #0b0c10; }\n#splash-light { opacity: 0; }\n/* The light behind the button: the same soft light as behind the videos. Two lights, a warm and\n   a cold one, run around it until the room is ready. They turn on the graphics card, so they go on\n   while the window itself stands still. Made four times smaller, which looks the same. */\n#splash .glow { position: absolute; opacity: 0; }\n#splash .glow > i { position: absolute; top: 0; left: 0; overflow: hidden; width: 25%; height: 25%; transform-origin: 0 0; }\n#splash .near { border-radius: 14%; transform: scale(4); filter: blur(calc(var(--size) * 0.01)); }\n#splash .far { border-radius: 50%; transform: translate(-16%, -25%) scale(5.28, 6); filter: blur(calc(var(--size) * 0.024)); opacity: 0.5; }\n#splash .glow b { position: absolute; top: 50%; left: 50%; width: 130%; aspect-ratio: 1; margin: -65%; background: conic-gradient(from 250deg, #ff7a2e, #f7a98a 13%, #7a5f9c 32%, #2c3f8f 40%, #2f7dff 50%, #b9b4f6 64%, #83588a 82%, #a8442a 92%, #ff7a2e); animation: around 1.6s linear infinite; will-change: transform; }\n@keyframes around { to { transform: rotate(1turn); } }\n#splash .grain { position: absolute; inset: 0; opacity: 0.5; }\n:is(#splash, #splash-light) canvas { position: absolute; max-width: none; }\n#splash img { position: absolute; left: 50%; opacity: 0; transform: translateX(-50%); }\n\n/* The dark moment while the window changes its size */\n#veil { position: fixed; z-index: 90; inset: 0; background: #000; opacity: 0; pointer-events: none; transition: opacity 0.26s; }\n.veiled #veil { opacity: 1; transition-duration: 0.11s; }\n.veiled :is(#wall, .tv, #deck, .view, #names) { transition: none; }\n\n/* --- The window --- */\n#app { position: absolute; inset: 0; overflow: clip; background: var(--room); }\n/* Blurred while small and then enlarged: the same look for a fraction of the work. */\n#light { position: absolute; top: -12%; left: -12%; width: 15.5%; height: 15.5%; transform: scale(8); transform-origin: 0 0; filter: blur(18px) saturate(1.5) brightness(var(--glow, 1)); opacity: 0.85; }\n#shade { position: absolute; inset: 0; background: linear-gradient(color-mix(in oklch, var(--room) 62%, transparent), transparent 165px), radial-gradient(ellipse 90% 75% at 50% 34%, transparent 35%, color-mix(in oklch, var(--room) 55%, transparent) 100%), linear-gradient(transparent 46%, color-mix(in oklch, var(--room) 84%, transparent) 84%); transition: background-color 0.5s; }\n.away #shade { background-color: color-mix(in oklch, var(--room) 74%, transparent); }\n\n/* The window is moved by its top edge. */\nheader { -webkit-app-region: drag; position: absolute; z-index: 5; inset: 0 0 auto; display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; height: 90px; padding: 0 33px; transition: opacity 0.4s; }\nheader button { -webkit-app-region: no-drag; }\nnav { display: flex; gap: 9px; }\nnav button { min-height: 66px; padding: 0 24px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; transition: color 0.2s, background 0.2s; }\nnav button:hover { color: var(--text); }\nnav button[aria-current] { color: var(--text); font-weight: 700; background: rgb(255 255 255 / 0.1); }\n.win { display: flex; gap: 3px; margin-inline: -12px; }\n.win:last-child { justify-self: end; }\n.win button { display: grid; place-items: center; width: 66px; height: 60px; border-radius: 15px; color: var(--soft); }\n.win button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.win .close:hover { background: #d13438; color: #fff; }\n.win svg { width: 25.5px; height: 25.5px; }\n/* From the song back to the search or the list it was picked from */\n#return { position: absolute; top: 12px; inset-inline-start: 237px; display: flex; align-items: center; gap: 13.5px; max-width: min(420px, calc(50vw - 495px)); height: 66px; padding-inline: 9px 27px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 24px; font-weight: 600; transition: background 0.2s, color 0.2s, opacity 0.3s, transform var(--move), visibility 0s; }\n#return svg { flex: none; width: 48px; height: 48px; padding: 10.5px; border-radius: 50%; background: var(--light); color: var(--on-light); stroke-width: 2.4; transition: transform 0.25s; }\n#return span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#return:hover { background: rgb(255 255 255 / 0.2); }\n#return:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n.away #return { visibility: hidden; opacity: 0; transform: translateX(calc(-14px * var(--side))); transition: opacity 0.2s, transform var(--move), visibility 0s 0.2s; }\n[dir='ltr'] #return { inset-inline-start: 168px; }\n[dir='ltr'] #return svg { scale: -1 1; }\n\n/* In English the room is mirrored, but Windows keeps its buttons on the right. */\n[dir='ltr'] .win:first-child { flex-direction: row-reverse; justify-self: end; order: 3; }\n[dir='ltr'] nav { order: 2; }\n[dir='ltr'] .win:last-child { justify-self: start; }\n[dir='ltr'] :is([data-do='back'], [data-do='next']) svg { transform: scaleX(-1); }\n\n/* --- Now playing: screens hanging in the room --- */\n.view { position: absolute; inset: 90px 0 0; transition: opacity 0.4s, transform var(--move), visibility 0s; }\n.view[inert] { visibility: hidden; opacity: 0; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n#now[inert] { transform: scale(0.94); }\n/* It fades only when it is left. Coming from the corner of the home it would show up large for a moment. */\n#selah:not(.leaving) #now[inert] { transition: none; }\n#wall { position: absolute; top: 9px; left: 50%; width: var(--screen); aspect-ratio: 16 / 9; margin-left: calc(var(--screen) / -2); perspective: 2250px; transition: transform var(--move); }\n.tv { position: absolute; inset: 0; overflow: hidden; border-radius: 27px; background: var(--raised); cursor: pointer; transition: transform var(--move), opacity 0.6s, filter 0.6s; }\n.tv img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The real video waits under the picture of the song, and is uncovered once it plays. */\n#stage { position: absolute; z-index: 2; inset: 0; overflow: hidden; border-radius: 27px; background: #000; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); opacity: 0; }\n/* The page in it always keeps one size and is only scaled. When its size changed, YouTube\n   laid everything out again and the video stood still for a moment. */\n#stage webview { position: absolute; top: 0; left: 0; width: var(--page); height: calc(var(--page) * 0.5625); transform: scale(var(--scale, 1)); transform-origin: 0 0; pointer-events: none; } /* the mouse belongs to this window, not to the page */\n#stage.live { opacity: 1; }\n/* Films come with black bars above and below. The screen on the wall is cut to the picture. */\n#selah:not(.big, .mini) :is(#stage, .tv) { clip-path: inset(var(--bars, 0%) 0 round 27px); }\n.tv[data-pos='0'].live { opacity: 0; transition: transform var(--move), opacity 0.35s; }\n.tv[data-pos='0'] { z-index: 3; box-shadow: 0 45px 135px rgb(0 0 0 / 0.5); }\n.tv[data-pos='1'] { transform: translateX(calc(-89% * var(--side))) rotateY(calc(26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv[data-pos='-1'] { transform: translateX(calc(89% * var(--side))) rotateY(calc(-26deg * var(--side))) scale(0.66); filter: brightness(0.5); }\n.tv:is([data-pos='1'], [data-pos='-1']):hover { filter: brightness(0.85); }\n.tv[data-pos='2'] { transform: translateX(calc(-150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n.tv[data-pos='-2'] { transform: translateX(calc(150% * var(--side))) scale(0.5); opacity: 0; pointer-events: none; }\n/* The light behind the screen, moved by the bass */\n#halo { position: absolute; z-index: 1; inset: calc(6% + var(--bars, 0%) * 0.56) 3%; border-radius: 90px; background: var(--light); filter: blur(69px); opacity: 0; }\n#floor { position: absolute; top: calc(100% + 7.5px); translate: 0 calc(var(--bars, 0%) / -0.46); left: 0; width: 100%; height: 46%; transform: scaleY(-1); filter: blur(18px); opacity: 0.5; mask: linear-gradient(transparent 20%, #000) no-repeat, linear-gradient(to right, transparent, #000 12% 88%, transparent) no-repeat; mask-composite: intersect; }\n\n#deck { position: absolute; left: 50%; bottom: 30px; width: var(--screen); min-width: min(930px, calc(100vw - 60px)); transform: translateX(-50%); transition: opacity 0.4s, transform var(--move); }\n/* Next to an open panel the names move over, so the panel may use the whole height. */\n#names { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 39px; align-items: center; transition: padding var(--move); }\n.open:not(.big) #names { padding-inline-start: max(0px, calc(4vw + var(--panel) + 39px - (100vw - var(--deck)) / 2)); }\n#title { text-align: var(--text-side); font-size: calc(clamp(60px, 5.6vw, 123px) * var(--fit, 1)); font-weight: 900; font-stretch: 62.5%; line-height: 0.95; letter-spacing: -0.01em; text-shadow: 0 3px 45px rgb(0 0 0 / 0.35); margin-bottom: -0.14em; padding-bottom: 0.2em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#artist { margin-top: 6px; overflow: hidden; color: var(--text); font-size: 33px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n.swap { animation: swap 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes swap { from { opacity: 0; transform: translateY(27px); } }\n.line { appearance: none; display: block; width: 100%; height: 36px; margin: 0; background: linear-gradient(to left, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)) center / 100% 6px no-repeat; cursor: pointer; }\n[dir='ltr'] .line { background-image: linear-gradient(to right, var(--light) var(--fill, 0%), rgb(255 255 255 / 0.22) var(--fill, 0%)); }\n.line::-webkit-slider-thumb { appearance: none; width: 22.5px; height: 22.5px; border-radius: 50%; background: var(--text); transform: scale(0); transition: transform 0.15s; }\n.line:is(:hover, :focus-visible)::-webkit-slider-thumb { transform: none; }\n.time { display: grid; grid-template-columns: auto 1fr auto; gap: 21px; align-items: center; margin-top: 18px; color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n.controls { display: grid; grid-template-columns: 1fr auto 1fr; gap: 24px; align-items: center; margin-top: 12px; }\n[data-do='like'][aria-pressed='true'] svg { fill: currentColor; }\n.transport { display: flex; align-items: center; gap: 27px; }\n.transport button { display: grid; place-items: center; width: 72px; height: 72px; border-radius: 50%; transition: background 0.15s, color 0.15s, transform 0.15s; }\n.transport button:not(.play):hover { background: rgb(255 255 255 / 0.13); }\n.transport svg { width: 45px; height: 45px; fill: currentColor; stroke: none; }\n.transport .play { width: 99px; height: 99px; background: var(--light); color: var(--on-light); }\n.play:hover { transform: scale(1.06); }\n.play:active { transform: scale(0.95); }\n.playing .if-paused, #selah:not(.playing) .if-playing { display: none; }\n/* Each button stands by what it is about: what is felt for the song by its name, the sound by the\n   volume, and what is seen on the other side. */\n.feel button::after { margin-bottom: 7.5px; }\n.feel { grid-area: 1 / 2 / 3; display: flex; gap: 15px; }\n.feel button { display: grid; place-items: center; width: 84px; height: 84px; border-radius: 50%; background: rgb(255 255 255 / 0.08); transition: background 0.15s, color 0.15s, transform 0.15s; }\n.feel button:hover { background: rgb(255 255 255 / 0.17); }\n.feel button:active { transform: scale(0.92); }\n.feel button[aria-pressed='true'] { background: color-mix(in oklch, var(--light) 24%, transparent); color: var(--light); }\n.feel svg { width: 42px; height: 42px; }\n.tools { display: flex; gap: 6px; margin-inline-start: -10px; }\n:is(.tools, .volume) button { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 50%; transition: background 0.15s, color 0.15s; }\n:is(.tools button, [data-do='sound']) { color: var(--soft); }\n:is(.tools, .volume) button:hover { background: rgb(255 255 255 / 0.13); color: var(--text); }\n:is(.tools, .volume) button:is([aria-pressed='true'], [aria-expanded='true']) { color: var(--light); }\n/* Their names, for whoever points at them */\n:is(.feel, .tools, .volume) button { position: relative; }\n:is(.feel, .tools, .volume) button::after { content: attr(aria-label); position: absolute; z-index: 3; bottom: 100%; left: 50%; padding: 6px 15px 7.5px; border-radius: 15px; background: rgb(0 0 0 / 0.82); color: #fff; font-size: 20.25px; font-weight: 500; line-height: 1.2; white-space: nowrap; opacity: 0; transform: translate(-50%, 6px); transition: opacity 0.14s, transform 0.14s; pointer-events: none; }\n:is(.feel, .tools, .volume) button:is(:hover, :focus-visible):not([aria-expanded='true'])::after { opacity: 1; transform: translate(-50%, 0); transition-delay: 0.12s; }\n\n/* The volume: always in sight, with its number */\n.volume { display: flex; align-items: center; gap: 12px; justify-self: end; width: min(420px, 100%); }\n.volume output { flex: none; width: 3.1em; font-size: 25.5px; font-weight: 700; font-variant-numeric: tabular-nums; text-align: end; }\n.silent .if-heard, #selah:not(.silent) .if-silent { display: none; }\n/* and large for a moment while it changes */\n#flash { position: absolute; z-index: 4; top: 50%; left: 50%; padding: 6px 51px 15px; border-radius: 51px; background: rgb(0 0 0 / 0.55); font-size: 126px; font-weight: 900; font-stretch: 75%; line-height: 1.15; opacity: 0; transform: translate(-50%, -50%) scale(0.92); transition: opacity 0.35s, transform 0.35s; pointer-events: none; }\n#flash.on { opacity: 1; transform: translate(-50%, -50%); transition-duration: 0.08s; }\n\n/* What comes next, under the screen on the side */\n#upnext { position: absolute; top: calc(var(--screen) * 0.5625 * 0.845 + 33px); inset-inline-end: 36px; display: grid; gap: 3px; width: calc((100vw - var(--screen)) / 2 - 84px); text-align: start; transition: opacity 0.3s; }\n#upnext small { color: var(--soft); font-size: 21px; }\n#upnext b { text-align: var(--text-side); display: -webkit-box; overflow: hidden; font-size: 25.5px; line-height: 1.25; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n/* Subtitles: what was said already is bright, and the rest waits. #subs is the part of the\n   picture that is seen, and they stay whole in it wherever they were dragged and whatever\n   their size: --x is the place of their middle, --y is 0 at the top and 1 at the bottom. */\n#subs { --room: 0px; position: absolute; z-index: 4; inset: var(--bars, 0%) 0; container-type: size; pointer-events: none; }\n#sub { --size: 1; --low: calc(100cqh - 100% - var(--screen) * 0.028); --want: var(--low); position: absolute; top: 0; left: 0; width: max-content; max-width: 88cqw; padding: 0.22em 0.7em 0.32em; border-radius: 0.5em; background: rgb(8 9 12 / 0.8); font-size: max(18px, calc(clamp(25.5px, var(--screen) * 0.0275, 87px) * var(--size))); font-weight: 600; line-height: 1.32; text-align: center; translate: clamp(1cqw, var(--x, 0.5) * 100cqw - 50%, 99cqw - 100%) max(0px, min(var(--want), 100cqh - 100% - var(--room))); pointer-events: auto; cursor: grab; touch-action: none; transition: translate 0.35s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#sub.placed { --want: calc((100cqh - 100%) * var(--y)); }\n#sub p { text-wrap: balance; }\n#sub span { color: rgb(255 255 255 / 0.46); }\n#sub .said { color: #fff; }\n/* Under the mouse they show that they can be moved, and made larger from every corner */\n#sub::after { content: ''; position: absolute; inset: 0; border-radius: inherit; box-shadow: 0 0 0 2.25px rgb(255 255 255 / 0.55); opacity: 0; transition: opacity 0.15s; pointer-events: none; }\n#sub i { position: absolute; z-index: 1; width: 39px; height: 39px; margin: -13px; opacity: 0; transition: opacity 0.15s; cursor: nwse-resize; }\n#sub i::after { content: ''; position: absolute; inset: 10.5px; border-radius: 50%; background: #fff; box-shadow: 0 1.5px 9px rgb(0 0 0 / 0.5); transition: transform 0.15s; }\n#sub i:hover::after { transform: scale(1.25); }\n#sub i:nth-of-type(1) { top: 0; left: 0; }\n#sub i:nth-of-type(2) { top: 0; left: 100%; cursor: nesw-resize; }\n#sub i:nth-of-type(3) { top: 100%; left: 100%; }\n#sub i:nth-of-type(4) { top: 100%; left: 0; cursor: nesw-resize; }\n#sub:hover::after, #sub:hover i, .holding #sub::after, .holding #sub i { opacity: 1; }\n.big.quiet:not(.holding) #sub { cursor: none; }\n.big.quiet:not(.holding) #sub::after, .big.quiet:not(.holding) #sub i { opacity: 0; }\n.holding #sub { cursor: grabbing; transition: none; }\n/* a line down the middle, when they are exactly on it */\n#subs::before { content: ''; position: absolute; inset: 0 calc(50% - 1.13px); background: linear-gradient(transparent, rgb(255 255 255 / 0.5) 20% 80%, transparent); opacity: 0; }\n.holding.centred #subs::before { opacity: 1; }\n.offering #subs { --room: calc(var(--screen) * 0.228); }\n.big #subs { inset: calc((var(--screen) * 0.5625 - 100vh) / 2) calc((var(--screen) - 100vw) / 2); }\n.big #sub { --low: calc(94cqh - 100%); }\n.big:not(.quiet) #subs { --room: calc(393px + 6vh); }\n.big.offering #subs { --room: calc(375px + 22vw * 0.5625 + 6vh); }\n.big.holding #subs { --room: 0px; }\n.big.holding #deck { opacity: 0; }\n.mini #subs { inset: 0; }\n.mini #sub { --x: 0.5 !important; --size: 1 !important; --want: calc(100cqh - 100% - 15px); pointer-events: none; }\n.mini:hover #subs { opacity: 0; }\n\n/* Before the end of a song: what comes next, and two other ways to go on */\n#offers { --gap: clamp(15px, calc(var(--screen) * 0.016), 36px); position: absolute; z-index: 4; inset: auto 0 var(--bars, 0%); display: flex; justify-content: center; gap: var(--gap); padding: calc(var(--screen) * 0.09) 5% calc(var(--screen) * 0.022); border-radius: 0 0 27px 27px; background: linear-gradient(transparent, rgb(0 0 0 / 0.86) 62%); opacity: 0; pointer-events: none; transition: opacity 0.5s; }\n.offering #offers { opacity: 1; pointer-events: auto; }\n#offers button { flex: 0 1 calc(var(--screen) * 0.2); text-align: start; opacity: 0.72; transform: translateY(39px); transition: opacity 0.3s, transform var(--move); }\n.offering #offers button { transform: none; }\n.offering #offers button:nth-child(2) { transition-delay: 0s, 0.07s; }\n.offering #offers button:nth-child(3) { transition-delay: 0s, 0.14s; }\n#offers button:is(:hover, :focus-visible, [aria-pressed='true']) { opacity: 1; }\n#offers i { position: relative; display: block; overflow: hidden; aspect-ratio: 16 / 9; margin-bottom: 13.5px; border-radius: 18px; box-shadow: 0 0 0 0 var(--light); transition: box-shadow 0.25s; }\n#offers button:not([aria-pressed='true']):hover i { box-shadow: 0 0 0 3px rgb(255 255 255 / 0.55); }\n#offers [aria-pressed='true'] i { box-shadow: 0 0 0 4.5px var(--light); }\n#offers img { display: block; width: 100%; height: 100%; object-fit: cover; }\n/* The time that is left, on the one that comes next */\n#offers i::after { content: ''; position: absolute; inset: auto 0 0; height: 7.5px; background: linear-gradient(var(--light) 0 0) right / var(--left, 0%) 100% no-repeat rgb(0 0 0 / 0.55); opacity: 0; transition: background-size 0.3s linear, opacity 0.25s; }\n[dir='ltr'] #offers i::after { background-position: left; }\n#offers [aria-pressed='true'] i::after { opacity: 1; }\n#offers :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#offers b { font-size: clamp(21px, calc(var(--screen) * 0.0165), 37.5px); line-height: 1.25; color: #fff; }\n#offers span { color: rgb(255 255 255 / 0.72); font-size: clamp(18.75px, calc(var(--screen) * 0.013), 28.5px); }\n\n#upnext:hover b { text-decoration: underline; text-underline-offset: 6px; }\n@media (max-width: 1620px) { #upnext { display: none; } }\n\n/* A song that is still loading */\n.waiting .play { animation: breathe 0.8s infinite alternate ease-in-out; }\n@keyframes breathe { to { opacity: 0.55; } }\n/* Lyrics: the screen steps aside */\n#lyrics { position: absolute; top: 0; inset-inline-start: 5vw; width: 37vw; height: calc(var(--screen) * 0.5625); overflow: hidden; opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); mask: linear-gradient(transparent, #000 14% 82%, transparent); transition: opacity 0.4s, transform var(--move), visibility 0s 0.4s; }\n#lines { transition: transform 0.6s cubic-bezier(0.25, 0.9, 0.25, 1); }\n#lines p { text-align: var(--text-side); padding: 10.5px 0; font-size: clamp(36px, 3vw, 66px); font-weight: 800; font-stretch: 75%; line-height: 1.1; text-wrap: balance; color: rgb(255 255 255 / 0.32); transition: color 0.35s; cursor: pointer; }\n#lines p[data-part]:not(:first-child) { margin-top: 0.6em; }\n#lines p.past { color: rgb(255 255 255 / 0.5); }\n#lines p.on { color: var(--text); }\n#lyrics.plain { overflow-y: auto; scrollbar-width: none; }\n#lyrics.plain p { padding: 3px 0; font-size: 33px; font-weight: 500; font-stretch: 100%; color: var(--text); cursor: default; }\n#lyrics.untimed p { padding: 7.5px 0; font-size: 39px; cursor: pointer; }\n#lyrics.untimed p:hover { color: var(--light); }\n#lyrics.none p { margin-top: 20%; color: var(--soft); cursor: default; }\n#lyrics.none { mask: none; }\n#about { position: absolute; top: calc(var(--screen) * 0.5625 + 3px); inset-inline-start: 5vw; display: flex; align-items: center; gap: 6px; color: var(--soft); font-size: 20.25px; opacity: 0; visibility: hidden; }\n.sing #about { opacity: 1; visibility: visible; }\n#about button { min-height: 54px; padding: 0 18px; border-radius: 148.5px; }\n#about button:hover { background: rgb(255 255 255 / 0.12); color: var(--text); }\n.sing #lyrics { opacity: 1; visibility: visible; transform: none; transition: opacity 0.5s 0.15s, transform var(--move); }\n.aside #wall { transform: translateX(calc(-22vw * var(--side))) scale(0.74); }\n.aside :is(#floor, #upnext) { opacity: 0; pointer-events: none; }\n.aside.big #wall { transform: translateY(-50%); }\n.aside .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n\n/* Big screen */\n.big { --screen: max(100vw, calc(100vh * 16 / 9)); }\n.big #now { inset: 0; }\n.big #wall { top: 50%; transform: translateY(-50%); transition: none; }\n.big #stage { border-radius: 0; }\n.big .tv { border-radius: 0; }\n/* Here the picture of the song would cover everything for a moment, over a video that already\n   plays. So one video goes dark and the next one comes out of the dark. */\n.big.started .tv { display: none; }\n.big #stage.live { transition: opacity 0.3s; }\n.big .tv:not([data-pos='0']), .big :is(#floor, #upnext, #halo, #light, #shade) { display: none; }\n.big :is(#lyrics, #about) { visibility: hidden; }\n.big header { opacity: 0; pointer-events: none; }\n.big #deck { width: min(1650px, calc(100vw - 120px)); bottom: 51px; }\n.big.quiet { cursor: none; }\n.big.quiet #deck { opacity: 0; transform: translate(-50%, 45px); }\n.big #now::after { content: ''; position: absolute; pointer-events: none; inset: 40% 0 0; background: linear-gradient(transparent, rgb(0 0 0 / 0.7)); transition: opacity 0.4s; }\n.big.quiet #now::after { opacity: 0; }\n.big #deck { z-index: 2; }\n/* The ideas stand above the buttons, in one place whether the buttons are in sight or not. */\n.big #offers { inset: auto 0 calc((var(--screen) * 0.5625 - 100vh) / 2); padding: 16vh 5% 264px; border-radius: 0; }\n.big #offers button { flex-basis: min(450px, 21vw); }\n.big.offering #names { visibility: hidden; }\n.big.offering #now::after { display: none; } /* they bring their own shade */\n\n/* The panel for the sound and for the settings. It stands beside the screen, never on it. */\n/* Graphite and white, whatever song is playing. Color is kept for what the lights say. */\n#panel { --raised: #24262c; --lifted: #30333b; --light: #fff; --on-light: #15161a; --text: #f5f6f8; --soft: #9ea3ae; position: absolute; z-index: 6; top: 9px; inset-inline-start: 4vw; display: grid; gap: 21px; align-content: start; width: var(--panel); max-height: calc(100vh - 90px - 201px); padding: 24px 36px 24px; overflow-y: auto; scrollbar-width: none; border-radius: 42px; background: #15161a; color: var(--text); box-shadow: 0 36px 120px rgb(0 0 0 / 0.45), inset 0 0 0 1.5px rgb(255 255 255 / 0.06); opacity: 0; visibility: hidden; transform: translateX(calc(60px * var(--side))); transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s; }\n.open #panel { opacity: 1; visibility: visible; transform: none; transition: opacity 0.35s 0.08s, transform var(--move); }\n.open :is(#lyrics, #about) { opacity: 0; visibility: hidden; }\n#panel > header { all: unset; display: flex; align-items: center; gap: 3px; margin-bottom: -8px; }\n#panel h2 { flex: 1; font-size: 42px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n#panel h3 { margin: 0 0 12px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n#panel > header button { display: grid; color: var(--soft); place-items: center; width: 66px; height: 66px; margin-inline-end: -10px; border-radius: 50%; }\n#panel > header button:is(:hover, [aria-expanded='true']) { color: var(--text); }\n#panel > header button:hover { background: rgb(255 255 255 / 0.14); }\n#panel > header .leave { width: 60px; height: 60px; margin-inline: -2px 18px; background: var(--light); color: var(--on-light); transition: background 0.2s; }\n#panel > header .leave:hover { background: #d9dce3; color: var(--on-light); }\n.leave svg { transition: transform 0.25s; }\n#panel .leave svg { width: 30px; height: 30px; stroke-width: 2.4; }\n#panel .leave:hover svg { transform: translateX(calc(4.5px * var(--side))); }\n[dir='ltr'] #panel .leave svg { scale: -1 1; }\n.open #return { visibility: hidden; opacity: 0; } /* the panel has its own */\n#panel section { display: grid; gap: 21px; }\n#wave { width: 100%; height: 144px; color: var(--light); }\n.presets { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }\n.presets button, .choices button { border-radius: 24px; background: var(--raised); transition: background 0.2s, color 0.2s; }\n.presets button { display: grid; justify-items: center; gap: 7.5px; padding: 16.5px 6px 13.5px; }\n.presets svg { width: 78px; height: 36px; stroke-width: 2.4; }\n:is(.presets, .choices) button:hover { background: #3b3f49; }\n:is(.presets, .choices) button[aria-pressed='true'] { background: var(--light); color: var(--on-light); font-weight: 700; }\n.choices { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 12px; }\n.choices button { min-height: 69px; }\n.device { display: flex; align-items: center; gap: 18px; width: 100%; min-height: 72px; text-align: start; }\n.device i { flex: none; width: 15px; height: 15px; border-radius: 50%; background: #54d08a; }\n.device b { flex: 1; overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }\n.device span { color: var(--soft); }\n.device:hover span { color: var(--text); }\n.lost .device i { background: #ffb224; }\n#devices { display: grid; }\n#devices button { display: flex; align-items: center; justify-content: space-between; min-height: 69px; margin: 0 -10px; padding: 0 15px; border-radius: 19.5px; text-align: start; }\n#devices button:hover { background: var(--lifted); }\n#devices small { margin-inline-start: 15px; color: var(--soft); font-size: 21px; }\n#devices svg { width: 30px; height: 30px; color: var(--light); }\n#devices button:not([aria-pressed='true']) svg { display: none; }\n.row { display: flex; align-items: center; justify-content: space-between; gap: 24px; min-height: 81px; cursor: pointer; }\n.rows { display: grid; gap: 3px; }\ninput[role='switch'] { appearance: none; position: relative; flex: none; width: 69px; height: 40.5px; margin: 0; border-radius: 21px; background: rgb(255 255 255 / 0.25); cursor: pointer; transition: background 0.2s; }\ninput[role='switch']::before { content: ''; position: absolute; top: 4.5px; inset-inline-start: 4.5px; width: 31.5px; height: 31.5px; border-radius: 50%; background: #fff; transition: inset-inline-start 0.2s; }\ninput[role='switch']:checked { background: var(--light); }\ninput[role='switch']:checked::before { inset-inline-start: 33px; background: var(--on-light); }\n.keys { display: flex; flex-wrap: wrap; gap: 12px 21px; color: var(--soft); font-size: 21px; }\n.keys li { display: flex; align-items: center; gap: 10.5px; }\n.keys .credits { width: 100%; justify-content: center; font-size: 18.75px; opacity: 0.75; }\nkbd { font: inherit; }\n.keys kbd { display: grid; place-items: center; min-width: 45px; height: 42px; padding: 0 12px; border-radius: 12px; background: var(--lifted); box-shadow: inset 0 -3px 0 rgb(0 0 0 / 0.28); color: var(--text); font-size: 19.5px; font-weight: 600; }\n\n/* Three lights. Their colors always mean the same. */\n[data-level] { --lamp: #7b7f8a; }\n[data-level='ok'] { --lamp: #34d17c; }\n[data-level='warn'] { --lamp: #ffb224; }\n[data-level='bad'] { --lamp: #ff5a4f; }\n.status { display: grid; grid-template-columns: repeat(3, 1fr); padding: 9px 0 3px; }\n.status button { display: grid; justify-items: center; gap: 13.5px; border-radius: 27px; color: var(--soft); font-size: 21.75px; }\n.status button:hover { color: var(--text); }\n.status i { position: relative; display: grid; place-items: center; width: 90px; height: 90px; border-radius: 50%; background: color-mix(in srgb, var(--lamp) 15%, transparent); color: var(--lamp); transition: background 0.4s, color 0.4s, transform 0.2s; }\n.status button:hover i { transform: scale(1.06); }\n.status i svg { width: 40.5px; height: 40.5px; }\n.status i::after { content: ''; position: absolute; inset: 0; border: 3px solid var(--lamp); border-radius: 50%; opacity: 0; animation: lamp 3s infinite ease-out; }\n.status button:nth-child(2) i::after { animation-delay: 0.4s; }\n.status button:nth-child(3) i::after { animation-delay: 0.8s; }\n.status [data-level='bad'] i { background: var(--lamp); color: #fff; }\n.status [data-level='bad'] i::after { animation-duration: 1.1s; }\n.status [data-level='unknown'] i::after { animation: none; }\n.status [data-level='busy'] i { animation: breathe 0.5s infinite alternate ease-in-out; }\n@keyframes lamp { from { opacity: 0.6; transform: none; } 60%, to { opacity: 0; transform: scale(1.35); } }\n#trouble { display: flex; align-items: center; justify-content: space-between; gap: 21px; padding: 18px 24px; border-radius: 24px; background: color-mix(in srgb, var(--lamp) 16%, transparent); color: var(--text); font-size: 22.5px; line-height: 1.4; animation: swap 0.4s; }\n#trouble button { flex: none; min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: var(--lamp); color: #16120a; font-weight: 700; }\n/* The same light on the button that opens the settings */\n[data-do='settings'] { position: relative; }\n[data-do='settings']:is([data-level='warn'], [data-level='bad'])::after { content: ''; position: absolute; top: 9px; inset-inline-end: 10.5px; width: 15px; height: 15px; border: 3px solid var(--room); border-radius: 50%; box-sizing: content-box; background: var(--lamp); }\n\n.row > svg { flex: none; width: 37.5px; height: 37.5px; color: var(--soft); transition: color 0.3s; }\n.row:has(input:checked) > svg { color: var(--text); }\n#orb { fill: currentColor; }\n.row > span { flex: 1; font-size: 25.5px; }\n.row > span small { display: block; overflow: hidden; color: var(--soft); font-size: 20.25px; line-height: 1.3; text-overflow: ellipsis; white-space: nowrap; }\n#account { cursor: default; }\n#account-do { flex: none; min-height: 60px; padding: 0 27px; border-radius: 18px; background: var(--raised); font-size: 21.75px; font-weight: 600; }\n#account-do:hover { background: var(--lifted); }\n.row .choices { flex: none; gap: 3px; padding: 4.5px; border-radius: 19.5px; background: var(--raised); }\n.row .choices button { min-height: 51px; padding: 0 19.5px; border-radius: 15px; background: none; color: var(--soft); font-size: 21.75px; }\n.row .choices button:hover { background: none; color: var(--text); }\n.row .choices button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n\n/* The numbers, only with their signs */\n.numbers { display: grid; grid-template-columns: repeat(3, 1fr); padding-top: 21px; border-top: 1.5px solid var(--raised); }\n.numbers li { display: flex; align-items: center; justify-content: center; gap: 12px; min-height: 60px; }\n.numbers li + li { border-inline-start: 1.5px solid var(--raised); }\n.numbers svg { flex: none; width: 28.5px; height: 28.5px; color: var(--soft); }\n.numbers b { font-size: 27px; font-weight: 700; font-variant-numeric: tabular-nums; }\n.numbers button { display: grid; place-items: center; width: 54px; height: 54px; margin-inline: -4px -8px; border-radius: 50%; }\n.numbers button:hover { background: var(--lifted); }\n.numbers button:hover svg { color: var(--text); }\n\n.enter > *, .enter .row { animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n.enter > :nth-child(2) { animation-delay: 0.06s; }\n.enter > :nth-child(3) { animation-delay: 0.1s; }\n.enter > :nth-child(4) { animation-delay: 0.2s; }\n.enter > :nth-child(5) { animation-delay: 0.25s; }\n.enter > :nth-child(6) { animation-delay: 0.3s; }\n.enter .row:nth-child(2) { animation-delay: 0.14s; }\n.enter .row:nth-child(3) { animation-delay: 0.18s; }\n.enter .row:nth-child(4) { animation-delay: 0.22s; }\n@keyframes enter { from { opacity: 0; transform: translateY(24px); } }\n.big #panel { top: 6vh; max-height: 60vh; }\n\n/* --- Home: one large picture, and rows under it --- */\n#home { inset: 0; --side-room: max(5vw, 36px); --top: clamp(375px, 47vh, 780px); }\n#home[inert] { transform: scale(1.03); }\n#hero { position: absolute; z-index: 0; inset: 0; }\n/* The picture fills the whole window. It is darker where the words are, and under the rows. */\n#hero-picture { position: absolute; inset: 0; }\n#hero-picture img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 50% 22%; opacity: 0; transform: scale(1.06); transition: opacity 0.6s, transform 1.8s cubic-bezier(0.2, 0.8, 0.2, 1); }\n#hero-picture .on { opacity: 1; transform: none; }\n#hero::before { --dark: color-mix(in oklch, var(--room) 72%, #000); content: ''; position: absolute; z-index: 1; inset: 0; background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to left, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n[dir='ltr'] #hero::before { background: linear-gradient(color-mix(in srgb, var(--dark) 62%, transparent), transparent 195px), linear-gradient(to right, color-mix(in srgb, var(--dark) 88%, transparent), color-mix(in srgb, var(--dark) 52%, transparent) 36%, transparent 66%), linear-gradient(transparent 22%, color-mix(in srgb, var(--dark) 74%, transparent) 54%, var(--dark) 84%); }\n#hero-text { position: absolute; z-index: 2; inset-inline-start: var(--side-room); bottom: calc(100% - var(--top) + 21px); width: min(46vw, 960px); }\n#hero-label { display: block; margin-bottom: 12px; color: var(--light); font-size: 22.5px; font-weight: 600; }\n#hero-title { display: -webkit-box; overflow: hidden; padding-bottom: 0.1em; text-align: var(--text-side); font-size: clamp(57px, min(5.4vw, 9.500vh), 132px); font-weight: 900; font-stretch: 62.5%; line-height: 0.98; text-shadow: 0 3px 45px rgb(0 0 0 / 0.4); -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#hero-artist { margin-top: 3px; overflow: hidden; font-size: 30px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }\n#hero .row { justify-content: start; gap: 15px; margin-top: 18px; cursor: default; }\n#hero-play { display: flex; align-items: center; gap: 12px; height: 72px; padding: 0 36px 0 42px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-size: 27px; font-weight: 700; transition: transform 0.15s, background 0.5s; }\n#hero-play:hover { transform: scale(1.04); }\n#hero-play svg { fill: currentColor; stroke: none; margin-inline-start: -8px; }\n#hero-extras .extras { opacity: 1; gap: 9px; }\n#hero-extras .extras button { width: 72px; height: 72px; background: rgb(255 255 255 / 0.12); color: var(--text); }\n#hero-extras .extras button:hover { background: rgb(255 255 255 / 0.22); }\n/* Behind the picture nothing is seen. */\n.at-home.pictured:not(.nothing) :is(#light, #shade) { visibility: hidden; }\n\n#rows { position: absolute; z-index: 1; inset: calc(var(--top) + 3px) 0 0; overflow: hidden auto; scrollbar-width: none; padding: 12px 0 66px; mask: linear-gradient(transparent, #000 27px); }\n.started:not(.undocked) #rows { padding-bottom: 360px; }\n/* Only the rows in sight are worked on. */\n#rows { --card: clamp(285px, 17.500vw, 450px); --strip: calc((var(--card) - 27px) * 0.5625 + 42px); }\n#rows section { position: relative; margin-bottom: 18px; }\n#rows section:not(.genres) { content-visibility: auto; contain-intrinsic-block-size: calc(var(--strip) + 51px); }\n#rows h2 { display: flex; align-items: center; gap: 9px; min-height: 51px; padding-inline: var(--side-room); font-size: 28.5px; font-weight: 700; }\n#rows ul { min-height: var(--strip); display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; padding: 6px calc(var(--side-room) - 13.5px) 9px; scroll-padding-inline: var(--side-room); }\n#rows li { position: relative; flex: none; width: var(--card); padding: 13.5px; border-radius: 30px; }\n#rows li i { position: relative; z-index: 0; display: block; overflow: hidden; aspect-ratio: 16 / 9; border-radius: 19.5px; background: rgb(255 255 255 / 0.07); }\n.card { cursor: pointer; }\n.card.at { background: rgb(255 255 255 / 0.11); }\n.card img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.card i::after { content: ''; position: absolute; z-index: 2; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 3.75px var(--light); opacity: 0; }\n.card.at i::after { opacity: 1; }\n/* How much of it was played */\n.card em { position: absolute; z-index: 2; inset: auto 31.5px 25.5px; height: 6px; border-radius: 13.5px; background: linear-gradient(var(--light) 0 0) right / var(--done) 100% no-repeat rgb(0 0 0 / 0.6); }\n[dir='ltr'] .card em { background-position: left; }\n/* The name stands on the picture itself. */\n.card > div:not(.extras) { position: absolute; z-index: 1; inset: auto 13.5px 13.5px; overflow: hidden; padding: 57px 19.5px 13.5px; border-radius: 0 0 19.5px 19.5px; background: linear-gradient(transparent, rgb(0 0 0 / 0.84) 62%); }\n.card.half > div:not(.extras) { padding-bottom: 28.5px; }\n.card :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.card b { color: #fff; font-size: 24px; line-height: 1.25; }\n.card span { color: rgb(255 255 255 / 0.74); font-size: 19.5px; line-height: 1.35; }\n.card small { position: absolute; z-index: 2; top: 25.5px; inset-inline-start: 25.5px; padding: 4.5px 13.5px; border-radius: 12px; background: rgb(0 0 0 / 0.72); color: #fff; font-size: 19.5px; font-weight: 600; }\n.card .extras { position: absolute; z-index: 2; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.card:is(:hover, :focus-within) .extras { opacity: 1; }\n.card .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.card .extras button:hover { background: var(--light); color: var(--on-light); }\n.ghost i { animation: breathe 0.9s infinite alternate ease-in-out; }\n.failed { display: none; }\n.all { display: grid; place-items: center; width: 51px; height: 51px; border-radius: 50%; color: var(--soft); opacity: 0; transition: opacity 0.2s, background 0.15s; }\nsection:hover > h2 .all, .all:focus-visible { opacity: 1; }\n.all:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.all svg { width: 28.5px; height: 28.5px; }\n.all .solid { fill: currentColor; stroke: none; }\n.turn { position: absolute; z-index: 3; top: calc(64.5px + clamp(258px, calc(17.500vw - 27px), 423px) * 0.28 - 34.5px + 13.5px); display: grid; place-items: center; width: 69px; height: 69px; border-radius: 50%; background: rgb(0 0 0 / 0.78); color: #fff; opacity: 0; pointer-events: none; transition: opacity 0.2s, background 0.15s; }\n.turn.after { inset-inline-end: 21px; }\n.turn.before { inset-inline-start: 21px; }\n.turn.before svg, [dir='ltr'] .turn.after svg { transform: scaleX(-1); }\n[dir='ltr'] .turn.before svg { transform: none; }\nsection.has-after:hover .turn.after, section.has-before:hover .turn.before { opacity: 1; pointer-events: auto; }\n.turn:hover { background: var(--light); color: var(--on-light); }\n.genres > div { display: flex; flex-wrap: wrap; gap: 10.5px; padding: 9px var(--side-room) 18px; }\n.genres button { min-height: 60px; padding: 0 21px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.genres button:hover { background: var(--light); color: var(--on-light); }\n#offline { position: absolute; inset: 0; display: none; align-content: center; justify-items: center; gap: 24px; color: var(--soft); font-size: 30px; text-align: center; }\n.nothing #offline { display: grid; }\n.nothing #rows { visibility: hidden; }\n#offline button { min-height: 72px; padding: 0 36px; border-radius: 148.5px; background: var(--light); color: var(--on-light); font-weight: 700; }\nnav [data-view='search'] { display: grid; place-items: center; padding: 0 19.5px; }\nnav [data-view='search'] svg { width: 31.5px; height: 31.5px; }\n\n/* The song that plays, small in the corner of every other place. It is the real video, moved there. */\n#dock { position: absolute; z-index: 4; bottom: 33px; inset-inline-end: 36px; display: none; grid-template-columns: 1fr auto auto; align-items: center; gap: 3px 6px; width: var(--peek); padding-bottom: 12px; border-radius: 30px; animation: swap 0.4s; }\n.away.started:not(.undocked) #dock { display: grid; }\n#dock .peek { grid-column: 1 / -1; width: 100%; aspect-ratio: 16 / 9; border-radius: 30px 30px 0 0; }\n#dock .leave { position: absolute; top: 12px; inset-inline-end: 12px; display: grid; place-items: center; width: 48px; height: 48px; border-radius: 50%; background: rgb(0 0 0 / 0.66); color: #fff; transition: background 0.15s; }\n#dock .leave:hover { background: #d13438; }\n#dock .leave svg { width: 25.5px; height: 25.5px; fill: none; stroke: currentColor; stroke-width: 2.4; }\n#dock p { overflow: hidden; padding-inline-start: 21px; }\n#dock :is(b, small) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#dock b { font-size: 23.25px; line-height: 1.3; }\n#dock small { color: var(--soft); font-size: 19.5px; }\n#dock :is(.play, .next) { display: grid; place-items: center; width: 60px; height: 60px; border-radius: 50%; }\n#dock .next { margin-inline-end: 9px; }\n#dock :is(.play, .next):hover { background: rgb(255 255 255 / 0.16); }\n#dock svg { fill: currentColor; stroke: none; }\n.away.started:not(.undocked) #now[inert] { z-index: 3; inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; pointer-events: none; }\n.away #now > :not(#wall), .away #wall > :not(#stage, .tv[data-pos='0']) { opacity: 0 !important; visibility: hidden !important; transition: none; }\n.away.started:not(.undocked) #wall { --screen: var(--peek); top: auto; bottom: 33px; left: auto; inset-inline-end: 36px; margin: 0; padding-bottom: 90px; box-sizing: content-box; border-radius: 30px; background: #17181c; box-shadow: 0 30px 90px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.08); opacity: 1; perspective: none; transform: none; transition: none; }\n.away.started:not(.undocked) :is(#stage, .tv) { inset: 0 0 90px; border-radius: 30px 30px 0 0; clip-path: none !important; box-shadow: none; }\n/* Where the listener put it: --dock-x from left to right, --dock-y from the bottom up. Then it\n   floats over everything, and nothing makes room for it. */\n.moved.away.started:not(.undocked) :is(#dock, #wall) { right: auto; left: calc(36px + var(--dock-x) * (100vw - var(--peek) - 72px)); bottom: calc(33px + var(--dock-y) * (100vh - var(--peek) * 0.5625 - 90px - 90px - 42px)); }\n#dock .peek, #dock p { cursor: grab; touch-action: none; }\n.carrying #dock, .carrying #dock * { cursor: grabbing; }\n.carrying #wall { box-shadow: 0 51px 135px rgb(0 0 0 / 0.75), 0 0 0 3px var(--light) !important; }\n/* Beside the results and under the songs of a list, never over them */\n.away.started:not(.undocked, .moved) #search { padding-inline-end: calc(var(--peek) + 90px); }\n.away.started:not(.undocked, .moved) #songs { align-self: start; max-height: calc(100vh - 90px - 3vh - var(--peek) * 0.5625 - 90px - 60px); mask: linear-gradient(#000 calc(100% - 60px), transparent); }\n\n/* --- Search --- */\n#search { display: grid; grid-template-rows: auto 1fr; padding: 3vh max(7vw, 36px) 0; transform: none; }\n#search[inert] { transform: translateY(-24px); }\n#field { display: flex; align-items: center; gap: 21px; width: min(930px, 100%); height: 90px; margin-bottom: 21px; padding: 0 33px; border-radius: 30px; background: rgb(255 255 255 / 0.09); cursor: text; transition: background 0.2s; }\n#field:focus-within { background: rgb(255 255 255 / 0.14); }\n#field svg { flex: none; color: var(--soft); }\n#query { flex: 1; min-width: 0; padding: 0; border: 0; outline: 0; text-align: var(--text-side); background: none; font-size: 36px; font-weight: 700; line-height: 1.4; caret-color: var(--light); }\n/* An empty field has no language of its own, so it follows the page. */\n[dir='rtl'] :is(#query, #mine input):placeholder-shown { direction: rtl; }\n#query::selection { background: color-mix(in oklch, var(--light) 38%, transparent); }\n#query::placeholder { color: var(--soft); font-weight: 500; }\n#results { overflow-y: auto; scrollbar-width: none; margin: 0 -14px; padding-bottom: 45px; }\n#results li { display: grid; grid-template-columns: 186px 1fr auto auto; gap: 30px; align-items: center; padding: 13.5px 21px; border-radius: 30px; cursor: pointer; }\n#results img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 16.5px; }\n#results li > div, #songs li > div { overflow: hidden; text-align: start; }\n#small p { text-align: start; }\n:is(#results, #songs, #small, .device) b { text-align: var(--text-side); }\n#results b, #songs b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results b { display: block; font-size: 33px; font-weight: 700; line-height: 1.2; }\n#results span { color: var(--soft); }\n#results li[aria-selected='true'] { grid-template-columns: 258px 1fr auto auto; background: rgb(255 255 255 / 0.11); }\n#results li[aria-selected='true'] b { font-size: 39px; font-weight: 800; }\n#results .sign { display: flex; align-items: center; justify-content: center; gap: 4.5px; width: 72px; height: 72px; border-radius: 50%; background: var(--light); color: var(--on-light); transition: transform 0.2s; }\n#results li:hover .sign { transform: scale(1.08); }\n#results .sign svg { width: 37.5px; height: 37.5px; fill: currentColor; }\n/* Three bars that move with nothing: only a sign that this song plays */\n#results .sounds { background: none; color: var(--light); }\n#results .sounds b { width: 7.5px; height: 33px; border-radius: 4.5px; background: currentColor; transform-origin: bottom; animation: sounds 0.9s infinite alternate ease-in-out; }\n#results .sounds b:nth-child(2) { animation-duration: 0.62s; }\n#results .sounds b:nth-child(3) { animation-duration: 0.78s; }\n#selah:not(.playing) .sounds b { animation-play-state: paused; }\n@keyframes sounds { from { transform: scaleY(0.25); } to { transform: none; } }\n#results #hint, #songs #hint { display: block; cursor: default; background: none; }\n/* What else can be done with a song: only on the one that is pointed at */\n.extras { display: flex; gap: 3px; opacity: 0; transition: opacity 0.15s; }\n:is(#results, #songs) li:is(:hover, :focus-within) .extras, #results:not(.ideas) li[aria-selected='true'] .extras { opacity: 1; }\n.extras button { display: grid; flex: none; place-items: center; width: 63px; height: 63px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.extras button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.extras svg { width: 34.5px; height: 34.5px; }\n.extras .solid { fill: currentColor; }\n.extras [data-kind='unlike'] { color: var(--light); }\n[dir='ltr'] .extras svg { transform: scaleX(-1); }\n/* Ideas before anything was typed */\n#results.ideas { display: grid; grid-template-columns: repeat(auto-fill, minmax(345px, 1fr)); gap: 12px; align-content: start; }\n#results.ideas .title { display: block; grid-column: 1 / -1; padding: 21px 21px 3px; color: var(--soft); font-size: 28.5px; cursor: default; }\n#results.ideas li:not(.title, #hint), #results.ideas li[aria-selected='true'] { display: grid; grid-template-columns: 1fr; gap: 13.5px; align-content: start; padding: 15px 15px 21px; animation: enter 0.5s backwards cubic-bezier(0.2, 0.9, 0.3, 1); }\n#results.ideas li:not(.title, #hint):hover { background: rgb(255 255 255 / 0.07); }\n#results.ideas img { border-radius: 21px; }\n#results.ideas li > div { padding: 0 6px; }\n#results.ideas li { position: relative; }\n#results.ideas li > .extras { position: absolute; top: 27px; inset-inline-end: 27px; gap: 9px; padding: 0; }\n#results.ideas .extras button { width: 57px; height: 57px; background: rgb(0 0 0 / 0.72); color: #fff; }\n#results.ideas .extras button:hover { background: var(--light); color: var(--on-light); }\n#results.ideas li span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#results.ideas li b, #results.ideas li[aria-selected='true'] b { font-size: 27px; font-weight: 700; font-stretch: 100%; }\n#hint { padding: 36px 21px; color: var(--soft); font-size: 30px; }\n\n/* What kind is looked for */\n#search { grid-template-rows: auto auto auto minmax(0, 1fr); isolation: isolate; }\n#results { grid-row: 4; }\n#kinds { grid-row: 2; display: flex; flex-wrap: wrap; gap: 9px; margin: -2px 0 18px; }\n#kinds button { min-height: 54px; padding: 0 22.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.08); color: var(--soft); font-size: 22.5px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n#kinds button:hover { background: rgb(255 255 255 / 0.17); color: var(--text); }\n#kinds button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n#search:has(> #results.ideas) #kinds { display: none; }\n#results { transition: opacity 0.2s; }\n#results.waiting { opacity: 0.45; }\n/* The artist whose name was typed */\n#who { grid-row: 3; display: grid; grid-template-columns: 102px minmax(0, 1fr) auto; align-items: center; gap: 27px; margin: 0 -14px 9px; padding: 13.5px 21px; border-radius: 30px; background: rgb(255 255 255 / 0.06); text-align: start; transition: background 0.15s; }\n#who[hidden] { display: none; }\n#who:is(:hover, .at) { background: rgb(255 255 255 / 0.14); }\n#who.at { box-shadow: inset 0 0 0 3.75px var(--light); }\n#who > div { overflow: hidden; }\n#who :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#who b { font-size: 36px; font-weight: 800; line-height: 1.2; }\n#who span { color: var(--soft); }\n.face { display: block; overflow: hidden; aspect-ratio: 1; border-radius: 18px; background: rgb(255 255 255 / 0.08); }\n.face.artist { border-radius: 50%; }\n.face img { display: block; width: 100%; height: 100%; object-fit: cover; }\n#results .face { width: 108px; justify-self: center; }\n#results li.to-page, #results li.to-page[aria-selected='true'] { grid-template-columns: 126px minmax(0, 1fr) auto; }\n#results li.to-page[aria-selected='true'] .face { width: 126px; }\n#results .to-page div > span { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.sign.go { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); }\n#results .sign.go { background: rgb(255 255 255 / 0.14); color: var(--text); }\n.sign.go svg { width: 33px; height: 33px; fill: none !important; }\n[dir='ltr'] .sign.go svg { transform: scaleX(-1); }\n\n/* The page of an artist or an album */\n.paging > :is(#kinds, #who, #results) { display: none !important; }\n#page { grid-row: 2 / 5; overflow: hidden auto; scrollbar-width: none; margin: 0 calc(-1 * max(7vw, 36px)); padding: 0 max(7vw, 36px) 60px; }\n.away.started:not(.undocked, .moved) #page { margin-inline-end: calc(-1 * (var(--peek) + 90px)); padding: 0 max(7vw, 36px) 390px; }\n/* The time of a song is not under the small window. */\n.away.started:not(.undocked, .moved) .tracks { margin-inline-end: calc(var(--peek) - 30px); }\n.paging #field { position: relative; z-index: 2; }\n#page .wide { position: absolute; z-index: -1; top: calc(-1 * 90px); left: 0; width: 100%; height: min(62vh, 960px); object-fit: cover; object-position: 50% 25%; opacity: calc(0.86 * (1 - var(--gone, 0))); mask: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to left, rgb(0 0 0 / 0.3), #000 58%); mask-composite: intersect; animation: appear 0.6s; }\n[dir='ltr'] #page .wide { mask-image: linear-gradient(rgb(0 0 0 / 0.32) 75px, #000 255px 34%, transparent), linear-gradient(to right, rgb(0 0 0 / 0.3), #000 58%); }\n@keyframes appear { from { opacity: 0; } }\n#page .head { display: flex; align-items: end; gap: 33px; padding: 15px 0 27px; }\n#page.artist .head { min-height: min(34vh, 495px); }\n#page .head > div { flex: 1; min-width: 0; }\n#page .head > .face { flex: none; width: clamp(195px, 24vh, 330px); border-radius: 27px; box-shadow: 0 30px 75px rgb(0 0 0 / 0.45); }\n#page h1 { overflow: hidden; padding-bottom: 0.12em; font-size: clamp(60px, 6.2vw, 138px); font-weight: 900; font-stretch: 62.5%; line-height: 1; text-align: var(--text-side); text-overflow: ellipsis; text-shadow: 0 3px 45px rgb(0 0 0 / 0.5); white-space: nowrap; }\n#page:not(.artist) h1 { display: -webkit-box; font-size: clamp(48px, 3.8vw, 84px); line-height: 1.04; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#page .head p { font-size: 25.5px; text-shadow: 0 1.5px 18px rgb(0 0 0 / 0.6); }\n#page .head .do { display: flex; gap: 12px; margin-top: 18px; }\n#page .do button, #page .leave { display: grid; flex: none; place-items: center; width: 78px; height: 78px; border-radius: 50%; background: rgb(255 255 255 / 0.12); transition: background 0.15s, transform 0.15s; }\n#page .do button:hover, #page .leave:hover { background: rgb(255 255 255 / 0.24); }\n#page .do .main { background: var(--light); color: var(--on-light); }\n#page .do .main:hover { transform: scale(1.06); }\n#page .do .solid { fill: currentColor; stroke: none; }\n#page .leave { align-self: start; width: 66px; height: 66px; }\n[dir='ltr'] #page .leave svg { transform: scaleX(-1); }\n#page section { position: relative; margin-bottom: 30px; }\n#page h2 { display: flex; align-items: center; gap: 18px; min-height: 60px; font-size: 31.5px; font-weight: 700; }\n#page .more { min-height: 45px; padding: 0 18px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); color: var(--soft); font-size: 21px; font-weight: 600; }\n#page .more:hover { background: rgb(255 255 255 / 0.2); color: var(--text); }\n.tracks { margin: 0 -10px; }\n.tracks li { display: grid; grid-template-columns: 144px minmax(0, 1fr) auto 84px; align-items: center; gap: 27px; padding: 10.5px 15px; border-radius: 24px; cursor: pointer; }\n.tracks.numbered li { grid-template-columns: 51px minmax(0, 1fr) auto 84px; min-height: 87px; }\n.tracks li:hover { background: rgb(255 255 255 / 0.09); }\n.tracks li:is(:hover, :focus-within) .extras { opacity: 1; }\n.tracks img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.tracks em { color: var(--soft); font-style: normal; font-variant-numeric: tabular-nums; text-align: center; }\n.tracks div:not(.extras) { overflow: hidden; }\n.tracks div:not(.extras) > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tracks b { font-size: 27px; line-height: 1.3; }\n.tracks span { color: var(--soft); font-variant-numeric: tabular-nums; }\n.tracks li > span { text-align: end; }\n.tracks .playing-now :is(b, em) { color: var(--light); }\n.tracks .ghost { height: 102px; padding: 10.5px 15px; }\n.tracks .ghost i { grid-column: 1 / -1; height: 100%; border-radius: 18px; background: rgb(255 255 255 / 0.07); }\n.strip { display: flex; gap: 9px; overflow: auto hidden; scrollbar-width: none; margin: 0 -10px; padding: 3px 0; }\n.tile { position: relative; flex: none; width: 258px; padding: 15px; border-radius: 27px; cursor: pointer; transition: background 0.15s; }\n.tile.clip { width: 354px; }\n.tile:hover { background: rgb(255 255 255 / 0.1); }\n.tile.clip .face { aspect-ratio: 16 / 9; }\n.tile > div:not(.extras) { overflow: hidden; padding: 12px 3px 0; }\n.tile :is(b, span) { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.tile.artist :is(b, span) { text-align: center; }\n.tile b { font-size: 24px; line-height: 1.3; }\n.tile span { color: var(--soft); font-size: 20.25px; }\n.tile .extras { position: absolute; top: 24px; inset-inline-end: 24px; gap: 9px; }\n.tile:is(:hover, :focus-within) .extras { opacity: 1; }\n.tile .extras button { width: 54px; height: 54px; background: rgb(0 0 0 / 0.74); color: #fff; }\n.tile .extras button:hover { background: var(--light); color: var(--on-light); }\n.wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(252px, 1fr)); gap: 12px; margin: 0 -10px; }\n.wall .tile { width: auto; }\n#page .turn { top: 144px; }\n\n/* --- Library: names as large as the walls allow; pointing at one lights the room --- */\n#library { display: grid; grid-template-columns: 1.15fr 1fr; gap: 5vw; padding: 3vh max(7vw, 36px) 0; }\n#library[inert] { transform: translateY(36px); }\n#lists { display: grid; grid-template-rows: repeat(3, auto) minmax(0, 1fr); align-content: center; align-self: stretch; max-height: calc(100vh - 90px - 3vh); }\n#lists > button { display: flex; align-items: baseline; gap: 24px; width: 100%; padding: 4.5px 0; color: rgb(255 255 255 / 0.36); font-size: clamp(51px, min(5.6vw, 9.4vh), 126px); font-weight: 900; font-stretch: 62.5%; line-height: 1.02; text-align: start; white-space: nowrap; transition: color 0.3s; }\n#lists > button small { font-size: 24px; font-weight: 400; font-stretch: 100%; }\n#lists > button:hover { color: rgb(255 255 255 / 0.7); }\n#lists > button[aria-pressed='true'] { color: var(--text); }\n#lists > button:not([aria-pressed='true']) small { opacity: 0; }\n#mine { display: grid; grid-template-rows: auto minmax(0, 1fr); margin-top: 3.4vh; }\n#mine > header { all: unset; display: flex; align-items: center; justify-content: space-between; gap: 21px; min-height: 72px; padding-bottom: 12px; }\n#mine h2 { color: var(--soft); font-size: 25.5px; font-weight: 500; white-space: nowrap; }\n.import { display: flex; align-items: center; gap: 12px; min-height: 60px; padding-inline: 18px 25.5px; border-radius: 148.5px; background: rgb(255 255 255 / 0.1); font-size: 22.5px; font-weight: 600; white-space: nowrap; transition: background 0.15s, color 0.15s; }\n.import:hover { background: var(--light); color: var(--on-light); }\n.import svg { width: 27px; height: 27px; stroke-width: 2.4; }\n#mine input { flex: 1; max-width: 540px; height: 60px; padding: 0 25.5px; border: 0; border-radius: 148.5px; outline: 3px solid var(--light); background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#mine input::placeholder { color: var(--soft); }\n#mine ul { overflow-y: auto; scrollbar-width: none; padding-bottom: 45px; mask: linear-gradient(#000 calc(100% - 51px), transparent); }\n#mine li button { display: grid; grid-template-columns: 81px 1fr auto; gap: 21px; align-items: center; width: 100%; padding: 9px 18px 9px 9px; border-radius: 21px; text-align: start; transition: background 0.15s; }\n[dir='rtl'] #mine li button { padding: 9px 9px 9px 18px; }\n#mine li button:hover { background: rgb(255 255 255 / 0.08); }\n#mine li button[aria-pressed='true'] { background: rgb(255 255 255 / 0.15); }\n#mine i { display: grid; place-items: center; overflow: hidden; color: var(--soft); aspect-ratio: 1; border-radius: 15px; background: var(--raised); }\n#mine img { display: block; width: 100%; height: 100%; object-fit: cover; scale: 1.02; }\n#mine b { overflow: hidden; font-size: 25.5px; font-weight: 600; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n#mine small { color: var(--soft); font-size: 21px; font-variant-numeric: tabular-nums; }\n#songs { position: relative; align-self: center; max-height: calc(100vh - 90px - 3vh); overflow-y: auto; scrollbar-width: none; padding-bottom: 6vh; }\n#songs li { display: grid; grid-template-columns: 168px 1fr auto; gap: 24px; align-items: center; padding: 12px; border-radius: 25.5px; cursor: pointer; }\n/* The buttons take the place of the length. */\n#songs li > :is(.extras, span) { grid-area: 1 / 3; justify-self: end; }\n#songs li > span { pointer-events: none; }\n#songs li:is(:hover, :focus-within) > span { opacity: 0; }\n#songs:not(.queue) li { content-visibility: auto; contain-intrinsic-size: auto 118.5px; } /* thousands of songs, and only those that are seen cost something */\n#songs li.bar { display: flex; justify-content: space-between; content-visibility: visible; padding: 6px 12px 21px; cursor: default; }\n#songs li.bar:hover { background: none; }\n#songs .bar b { display: -webkit-box; overflow: hidden; font-size: 36px; font-weight: 800; font-stretch: 75%; line-height: 1.15; white-space: normal; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }\n#songs li.bar > div { overflow: visible; }\n.bar .do { display: flex; flex: none; gap: 6px; }\n.bar .do button { display: grid; place-items: center; width: 66px; height: 66px; border-radius: 50%; color: var(--soft); transition: background 0.15s, color 0.15s; }\n.bar .do button:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.bar .do .main { background: var(--light); color: var(--on-light); }\n.bar .do .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.bar .solid { fill: currentColor; }\n#songs .title { display: block; padding: 21px 12px 6px; color: var(--soft); font-size: 24px; cursor: default; }\n#songs li.title:hover { background: none; }\n#songs li.dragged { position: relative; z-index: 2; background: var(--lifted); box-shadow: 0 24px 66px rgb(0 0 0 / 0.5); cursor: grabbing; }\n.dragged .extras { visibility: hidden; }\n#songs li:hover { background: rgb(255 255 255 / 0.11); }\n#songs img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n#songs b { display: block; font-size: 27px; line-height: 1.25; }\n#songs span { color: var(--soft); font-size: 22.5px; font-variant-numeric: tabular-nums; }\n\n/* --- When there is nothing to play yet --- */\n#empty { position: absolute; inset: 0; display: grid; align-content: center; justify-items: center; gap: 15px; padding-bottom: 90px; text-align: center; }\n#empty h1 { font-size: clamp(84px, 10vw, 210px); font-weight: 900; font-stretch: 62.5%; line-height: 1; }\n#empty p { color: var(--soft); font-size: 30px; }\n#selah:not(.empty) #empty { display: none; }\n.empty :is(#wall, #offers, #deck, #lyrics, #about, #upnext) { visibility: hidden; }\n\n#toast { position: absolute; z-index: 8; top: 117px; left: 50%; display: flex; gap: 24px; align-items: center; min-height: 72px; padding: 0 33px; border-radius: 148.5px; background: var(--text); color: var(--on-light); font-weight: 600; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); animation: swap 0.35s; translate: 0 0; }\n#lost { position: absolute; z-index: 8; top: 111px; left: 50%; display: flex; align-items: center; gap: 27px; min-height: 78px; padding: 0 36px; border-radius: 148.5px; background: #ffb224; color: #2b1a00; font-weight: 700; box-shadow: 0 18px 60px rgb(0 0 0 / 0.4); transform: translateX(-50%); white-space: nowrap; }\n#lost button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n#toast { max-width: calc(100vw - 72px); white-space: nowrap; }\n#toast span { overflow: hidden; text-overflow: ellipsis; }\n#toast button { flex: none; }\n/* In the other places the top belongs to the search field. */\n.away #toast { top: auto; bottom: 39px; }\n#toast button { min-height: 66px; text-decoration: underline; text-underline-offset: 6px; }\n\n/* --- The small player: the same window, shrunk --- */\n#small { position: absolute; z-index: 9; inset: 0; display: none; align-content: space-between; padding: 18px 21px; background: linear-gradient(rgb(0 0 0 / 0.5), transparent 40%, rgb(0 0 0 / 0.8)); opacity: 0; transition: opacity 0.25s; -webkit-app-region: drag; }\n.mini:hover #small, .mini:not(.playing) #small { opacity: 1; }\n#small .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }\n#small .row > p { overflow: hidden; }\n#small b, #small small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n#small b { font-size: 31.5px; font-weight: 900; font-stretch: 75%; line-height: 1.15; }\n#small small { color: var(--soft); font-size: 21px; }\n#small button { -webkit-app-region: no-drag; display: grid; flex: none; place-items: center; width: 66px; height: 66px; border-radius: 50%; }\n#small button:hover { background: rgb(255 255 255 / 0.2); }\n#small .play { background: var(--light); color: var(--on-light); }\n#small :is(.play, .next) svg { fill: currentColor; stroke: none; }\n.mini { --screen: 100vw; }\n.mini #small { display: grid; }\n.mini :is(#home, #dock, header, #deck, #lyrics, #about, #floor, #halo, #toast, #tip, #tour, #lost, #panel, #upnext, #offers, #search, #library, .tv:not([data-pos='0'])) { display: none; }\n.mini #now { inset: 0; visibility: visible; opacity: 1; transform: none; transition: none; }\n.mini #wall { top: 0; transform: none; transition: none; }\n.mini :is(.tv, #stage) { border-radius: 0; }\n\n/* --- Tips at the right moment, and the tour --- */\n#tip { position: absolute; z-index: 7; top: 117px; left: 50%; display: flex; align-items: center; gap: 21px; max-width: calc(100vw - 72px); min-height: 93px; padding: 12px 15px 12px 33px; border: 1.5px solid rgb(255 255 255 / 0.14); border-radius: 33px; background: color-mix(in oklch, var(--room) 86%, transparent); backdrop-filter: blur(27px); box-shadow: 0 27px 90px rgb(0 0 0 / 0.5); font-size: 25.5px; font-weight: 600; transform: translateX(-50%); animation: tip 0.6s cubic-bezier(0.2, 0.9, 0.3, 1.2); }\n[dir='rtl'] #tip { padding: 12px 15px; }\n.away #tip { top: auto; bottom: 39px; }\n#tip > i { display: grid; flex: none; place-items: center; width: 69px; height: 69px; border-radius: 21px; background: var(--light); color: var(--on-light); }\n#tip svg { width: 54px; height: 54px; stroke-width: 2.6; }\n#tip button { flex: none; min-height: 63px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.12); font-size: 22.5px; }\n#tip button:hover { background: rgb(255 255 255 / 0.22); }\n#tip button:not(.got) { background: var(--light); color: var(--on-light); font-weight: 700; }\n@keyframes tip { from { opacity: 0; transform: translate(-50%, -16px) scale(0.94); } }\n#tip :is(.roll, .tap, .caret, .grow, .sweep, .slide, .pop) { animation: 1.5s infinite ease-in-out; transform-box: fill-box; transform-origin: center; }\n#tip .roll { animation-name: roll; }\n@keyframes roll { from { transform: translateY(-3px); opacity: 0.2; } 40% { opacity: 1; } to { transform: translateY(7.5px); opacity: 0; } }\n#tip .tap { animation-name: tap; }\n#tip .tap.b { animation-delay: 0.75s; }\n@keyframes tap { 0%, 30%, to { fill: transparent; } 12% { fill: rgb(0 0 0 / 0.28); } }\n#tip .caret { animation: caret 1s infinite steps(2, jump-none); }\n@keyframes caret { from { opacity: 1; } to { opacity: 0; } }\n#tip .grow { animation-name: grow; }\n@keyframes grow { from { transform: scale(0.7); } 60%, to { transform: scale(1.25); } }\n#tip .sweep { stroke-dasharray: 20; animation-name: sweep; }\n@keyframes sweep { from { stroke-dashoffset: 20; } 70%, to { stroke-dashoffset: 0; } }\n#tip .slide { animation-name: slide; animation-direction: alternate; }\n@keyframes slide { to { transform: translateY(-11px); } }\n#tip .pop { animation-name: pop; }\n@keyframes pop { 0%, to { transform: scale(0.75); opacity: 0.6; } 45% { transform: scale(1.1); opacity: 1; } }\n\n#tour { position: absolute; z-index: 9; inset: 0; display: grid; place-items: center; background: color-mix(in oklch, var(--room) 70%, transparent); backdrop-filter: blur(39px); animation: swap 0.5s; }\n#tour .tour-card { display: grid; gap: 15px; width: min(840px, calc(100vw - 72px)); text-align: center; animation: tour 0.6s cubic-bezier(0.2, 0.9, 0.3, 1); }\n@keyframes tour { from { opacity: 0; transform: translateY(30px); } }\n#tour h1 { margin-top: 39px; font-size: 66px; font-weight: 900; font-stretch: 75%; line-height: 1.05; }\n#tour .tour-card > p { color: var(--soft); font-size: 27px; text-wrap: balance; }\n#tour .t-steps { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; margin-top: 33px; }\n#tour .t-steps > :first-child { justify-self: start; }\n#tour .t-steps > :last-child { justify-self: end; }\n#tour .t-steps button { min-height: 75px; padding: 0 36px; border-radius: 148.5px; color: var(--soft); font-size: 25.5px; font-weight: 600; }\n#tour .t-steps button:hover { color: var(--text); }\n#tour .t-steps .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n#tour .t-steps .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); color: var(--on-light); }\n.t-dots { display: flex; gap: 12px; }\n.t-dots i { width: 12px; height: 12px; border-radius: 148.5px; background: rgb(255 255 255 / 0.25); transition: width 0.3s; }\n.t-dots .on { width: 39px; background: var(--light); }\n/* The scenes: the thing itself happens in them, again and again */\n.scene { position: relative; height: 405px; overflow: hidden; border-radius: 45px; background: radial-gradient(ellipse at 50% 120%, color-mix(in oklch, var(--light) 42%, transparent), transparent 70%), rgb(255 255 255 / 0.06); }\n.typing { display: grid; align-content: center; justify-items: center; gap: 18px; }\n.typing .t-field { display: flex; align-items: center; justify-content: flex-start; gap: 7.5px; width: 450px; height: 81px; margin-bottom: 12px; padding: 0 30px; border-radius: 27px; background: rgb(255 255 255 / 0.16); }\n.typing .t-field b { height: 19.5px; border-radius: 13.5px; background: var(--text); animation: typed 4s infinite steps(7); }\n.typing .t-field u { width: 4.5px; height: 39px; border-radius: 3px; background: var(--light); animation: caret 0.9s infinite steps(2, jump-none); }\n@keyframes typed { from { width: 0; } 32%, 92% { width: 192px; } to { width: 0; } }\n.typing .t-line { width: 450px; height: 51px; border-radius: 18px; background: linear-gradient(to var(--from, left), rgb(255 255 255 / 0.3) 78px, rgb(255 255 255 / 0.1) 78px); opacity: 0; animation: lines 4s infinite; }\n.typing .t-line:nth-child(2) { background: linear-gradient(to left, var(--on-light) 78px, var(--light) 78px); }\n[dir='ltr'] .typing .t-line { transform: scaleX(-1); }\n.typing .t-line:nth-child(3) { animation-delay: 0.1s; }\n.typing .t-line:nth-child(4) { animation-delay: 0.2s; }\n@keyframes lines { 0%, 34% { opacity: 0; translate: 0 18px; } 44%, 90% { opacity: 1; translate: 0 0; } to { opacity: 0; } }\n.wheeling .t-screens { position: absolute; inset: 0; }\n.wheeling .t-screens i { position: absolute; top: 69px; left: calc(50% - 157.5px); width: 315px; height: 177px; border-radius: 24px; background: linear-gradient(135deg, oklch(0.8 0.15 calc(var(--hue) + var(--turn))), oklch(0.45 0.13 calc(var(--hue) + var(--turn) + 40))); animation: screens 6s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n.wheeling i:nth-child(1) { --turn: 0; }\n.wheeling i:nth-child(2) { --turn: 110; animation-delay: -4.5s !important; }\n.wheeling i:nth-child(3) { --turn: 200; animation-delay: -3s !important; }\n.wheeling i:nth-child(4) { --turn: 290; animation-delay: -1.5s !important; }\n@keyframes screens { 0%, 18% { transform: none; opacity: 1; z-index: 2; } 25%, 43% { transform: translateX(calc(285px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } 50%, 68% { transform: translateX(calc(480px * var(--side))) scale(0.4); opacity: 0; } 69% { transform: translateX(calc(-320px * var(--side))) scale(0.4); opacity: 0; } 75%, 93% { transform: translateX(calc(-190px * var(--side))) scale(0.62); opacity: 0.45; z-index: 1; } to { transform: none; opacity: 1; z-index: 2; } }\n.t-mouse { position: absolute; bottom: 33px; left: calc(50% - 28.5px); width: 57px; height: 87px; border: 4.5px solid var(--text); border-radius: 30px; }\n.t-mouse b { position: absolute; top: 13.5px; left: calc(50% - 3.75px); width: 7.5px; height: 18px; border-radius: 4.5px; background: var(--light); animation: turned 1.5s infinite; }\n@keyframes turned { 0%, 55% { transform: none; opacity: 1; } 80% { transform: translateY(19.5px); opacity: 0; } 81% { transform: translateY(-5px); opacity: 0; } to { transform: none; opacity: 1; } }\n.seeking { display: grid; align-content: center; justify-items: center; gap: 60px; }\n.t-track { position: relative; width: 570px; height: 12px; border-radius: 13.5px; background: rgb(255 255 255 / 0.2); }\n.t-track b { position: absolute; inset-block: 0; inset-inline-start: 0; border-radius: 13.5px; background: var(--light); animation: moves 4s infinite cubic-bezier(0.3, 0, 0.2, 1); }\n.t-track b::after { content: ''; position: absolute; inset-inline-end: -11px; top: -7px; width: 33px; height: 33px; border-radius: 50%; background: var(--text); }\n@keyframes moves { 0%, 8% { width: 30%; } 16%, 24% { width: 44%; } 32%, 40% { width: 58%; } 48%, 60% { width: 72%; } 70%, 80% { width: 58%; } 90%, to { width: 30%; } }\n.t-caps { display: flex; gap: 21px; }\n.t-caps kbd { display: grid; place-items: center; width: 105px; height: 93px; border-radius: 24px; background: var(--raised); box-shadow: inset 0 -5px 0 rgb(0 0 0 / 0.3); font-size: 40.5px; font-weight: 800; animation: pressed 4s infinite; }\n.t-caps kbd:nth-child(2) { animation-name: pressedNext; }\n@keyframes pressedNext { 0%, 7%, 15%, 23%, 31%, 39%, 47%, to { background: var(--raised); color: var(--text); translate: 0 0; } 10%, 26%, 42% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n@keyframes pressed { 0%, 60%, 70%, 80%, 90%, to { background: var(--raised); color: var(--text); translate: 0 0; } 65%, 85% { background: var(--light); color: var(--on-light); translate: 0 4.5px; } }\n.t-room { position: absolute; inset: 51px 135px; border-radius: 27px; background: rgb(0 0 0 / 0.35); overflow: hidden; }\n.t-room b { position: absolute; z-index: 2; inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; border-radius: 18px; background: linear-gradient(135deg, var(--light), oklch(0.5 0.15 calc(var(--hue) + 40))); animation: shrink 4.5s infinite cubic-bezier(0.6, 0, 0.2, 1); }\n@keyframes shrink { 0%, 25% { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } 40%, 85% { inset-block-start: 201px; inset-inline-start: 411px; width: 138px; height: 81px; } to { inset-block-start: 21px; inset-inline-start: 87px; width: 396px; height: 223.5px; } }\n.t-room i { position: absolute; inset-inline-start: 33px; width: 330px; height: 57px; border-radius: 16.5px; background: rgb(255 255 255 / 0.17); opacity: 0; animation: lines 4.5s infinite; }\n.t-room i:nth-child(2) { top: 39px; }\n.t-room i:nth-child(3) { top: 117px; animation-delay: 0.08s; }\n.t-room i:nth-child(4) { top: 195px; animation-delay: 0.16s; }\n.keys .again { width: 100%; justify-content: center; }\n.keys .again button { min-height: 57px; padding: 0 27px; border-radius: 148.5px; background: var(--raised); color: var(--text); font-weight: 600; }\n.keys .again button:hover { background: var(--lifted); }\n\n@media (max-width: 1290px) {\n  header { grid-template-columns: auto 1fr auto; }\n  nav { justify-content: center; gap: 0; }\n  nav button { padding: 0 18px; }\n  #return { max-width: none; padding: 9px; }\n  #return span { display: none; }\n  :root { --screen: min(calc(100vw - 60px), calc((100vh - 495px) * 16 / 9)); }\n  .tv:not([data-pos='0']) { opacity: 0; pointer-events: none; }\n  .aside #wall { transform: none; opacity: 0.18; }\n  :root { --panel: min(660px, calc(100vw - 60px)); }\n  #panel { inset-inline-start: 30px; }\n  .open:not(.big) #names { padding: 0; }\n  #lyrics { inset-inline-start: 36px; width: calc(100vw - 72px); }\n  #library { grid-template: auto minmax(0, 1fr) / 1fr; gap: 21px; }\n  #lists { grid-template: auto minmax(0, 1fr) / repeat(3, auto); justify-content: start; gap: 0 42px; max-height: 44vh; }\n  #lists > button { font-size: 51px; }\n  #lists > button small { display: none; }\n  #mine { grid-column: 1 / -1; width: calc(100vw - 2 * max(7vw, 36px)); margin-top: 9px; }\n  #songs { align-self: stretch; max-height: none; }\n  .away.started:not(.undocked, .moved) #songs { align-self: stretch; max-height: none; padding-inline-end: calc(var(--peek) + 36px); mask: none; }\n  #results li, #results li[aria-selected='true'] { grid-template-columns: 165px 1fr auto; }\n  #results:not(.ideas) li > :last-child { display: none; }\n  #results.ideas { grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); }\n}\n/* The row under the song always has air in it: it looks at its own width, and not at that of the window. */\n#deck { container: deck / inline-size; }\n@container deck (max-width: 1140px) {\n  #names { column-gap: 24px; }\n  .feel { gap: 12px; }\n  .feel button { width: 72px; height: 72px; }\n  .feel svg { width: 37.5px; height: 37.5px; }\n  .tools { gap: 0; }\n  .transport { gap: 12px; }\n  .volume { gap: 6px; }\n  .volume button { width: 60px; height: 60px; }\n  .volume output { font-size: 22.5px; }\n}\n\n/* --- The listener's own playlists --- */\n.ways { display: flex; gap: 12px; }\n#mine .make { background: var(--light); color: var(--on-light); }\n#mine .make:hover { background: color-mix(in oklch, var(--light) 80%, #fff); }\n#mine li.part { padding: 18px 9px 6px; color: var(--soft); font-size: 21px; font-weight: 600; }\n#mine li.part:first-child { padding-top: 3px; }\ni.four { grid-template-columns: 1fr 1fr; }\ni.four img { height: 100%; aspect-ratio: 1; }\n#songs .title:has(.again) { display: flex; align-items: center; gap: 9px; min-height: 78px; margin-top: 15px; }\n.again { display: grid; place-items: center; width: 54px; height: 54px; border-radius: 50%; color: var(--soft); }\n.again:hover { background: rgb(255 255 255 / 0.16); color: var(--text); }\n.again svg { width: 28.5px; height: 28.5px; }\n#songs .fitting:not(:hover, :focus-within) { opacity: 0.72; }\n#songs .fitting .extras { opacity: 1; }\n#songs .fitting > span { opacity: 0; }\n#songs .fitting .extras button { background: rgb(255 255 255 / 0.12); color: var(--text); }\n#songs .fitting .extras button:hover { background: var(--light); color: var(--on-light); }\n#sheet { position: absolute; z-index: 8; inset: 0; display: grid; place-items: center; background: rgb(0 0 0 / 0.5); animation: appear 0.2s; }\n#sheet[hidden] { display: none; }\n.paper { display: grid; gap: 21px; box-sizing: border-box; width: min(750px, calc(100vw - 60px)); max-height: calc(100vh - 90px); padding: 36px; border-radius: 39px; background: var(--raised); box-shadow: 0 60px 180px rgb(0 0 0 / 0.6), 0 0 0 1.5px rgb(255 255 255 / 0.07); animation: tour 0.35s cubic-bezier(0.2, 0.9, 0.3, 1); }\n.paper h2 { font-size: 40.5px; font-weight: 900; font-stretch: 75%; line-height: 1.1; }\n.paper h3 { margin: 3px 0 -6px; color: var(--soft); font-size: 22.5px; font-weight: 500; }\n.paper input { box-sizing: border-box; width: 100%; min-width: 0; height: 81px; padding: 0 27px; border: 0; border-radius: 24px; outline: 0; background: rgb(255 255 255 / 0.09); color: var(--text); font: inherit; font-size: 30px; font-weight: 600; text-align: var(--text-side); }\n.paper input:focus { background: rgb(255 255 255 / 0.13); box-shadow: inset 0 0 0 3px var(--light); }\n.paper input::placeholder { color: var(--soft); font-weight: 500; }\n[dir='rtl'] .paper input:placeholder-shown { direction: rtl; }\n.chips { display: flex; flex-wrap: wrap; gap: 10.5px; }\n.chips button { min-height: 60px; padding: 0 24px; border-radius: 148.5px; background: rgb(255 255 255 / 0.09); font-size: 23.25px; font-weight: 600; transition: background 0.15s, color 0.15s; }\n.chips button:hover { background: rgb(255 255 255 / 0.18); }\n.chips button[aria-pressed='true'] { background: var(--light); color: var(--on-light); }\n.paper .other { width: 264px; height: 60px; padding: 0 24px; border-radius: 148.5px; font-size: 23.25px; }\n.paper .ends { display: flex; justify-content: end; gap: 12px; margin-top: 9px; }\n.paper .ends button { display: flex; align-items: center; gap: 10.5px; min-height: 72px; padding: 0 33px; border-radius: 148.5px; font-size: 24.75px; font-weight: 600; transition: background 0.15s; }\n.paper .ends button:hover { background: rgb(255 255 255 / 0.12); }\n.paper .ends .main { background: var(--light); color: var(--on-light); font-weight: 800; }\n.paper .ends .main:hover { background: color-mix(in oklch, var(--light) 80%, #fff); }\n.paper .ends .new { margin-inline-end: auto; padding-inline: 21px 30px; background: rgb(255 255 255 / 0.09); }\n.paper .ends svg { width: 28.5px; height: 28.5px; stroke-width: 2.3; }\n.paper .song { display: grid; grid-template-columns: 138px minmax(0, 1fr); gap: 21px; align-items: center; }\n.paper .song img { display: block; width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 15px; }\n.paper .song div > * { display: block; overflow: hidden; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper .song b { font-size: 27px; line-height: 1.25; }\n.paper .song span, .paper small { color: var(--soft); }\n.paper ul { overflow-y: auto; scrollbar-width: none; max-height: 44vh; margin: 0 -8px; }\n.paper li button { display: grid; grid-template-columns: 75px minmax(0, 1fr) auto 45px; gap: 21px; align-items: center; width: 100%; padding: 9px 12px; border-radius: 22.5px; text-align: start; transition: background 0.15s; }\n.paper li button:hover { background: rgb(255 255 255 / 0.09); }\n.paper li b { overflow: hidden; font-size: 25.5px; text-align: var(--text-side); text-overflow: ellipsis; white-space: nowrap; }\n.paper li i { display: grid; place-items: center; overflow: hidden; aspect-ratio: 1; border-radius: 15px; background: rgb(255 255 255 / 0.09); color: var(--soft); }\n.paper li i img { display: block; width: 100%; height: 100%; object-fit: cover; }\n.paper li .check { width: 42px; border-radius: 50%; color: transparent; }\n.paper li [aria-pressed='true'] .check { background: var(--light); color: var(--on-light); }\n.paper .check svg { width: 27px; height: 27px; stroke-width: 2.8; }\n.mini #sheet { display: none; }\n@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition: none !important; animation: none !important; } }\n\n/* Only what a TV has not, or has in another way. The rest is ui/style.css as it is. */\n#container, #app-background, body > div:not(#selah) { visibility: hidden !important; }\n#selah { position: fixed; z-index: 2147483000; inset: 0; color: var(--text); font: 400 24px/1.45 'Noto Sans Hebrew', sans-serif; text-align: start; user-select: none; } /* YouTube writes on the whole page */\n.win:first-child, [data-do='mini'] { display: none !important; }\n[dir='rtl'] #return { inset-inline-start: 33px; }\n#tv-player { position: absolute; inset: 0; }\n#tv-player video { position: absolute !important; inset: 0 !important; width: 100% !important; height: 100% !important; margin: 0 !important; object-fit: contain !important; transform: none !important; }\nheader > nav { grid-column: 2; }\nheader > .win:last-of-type { grid-column: 3; }\n[dir='ltr'] header > .win:last-of-type { grid-column: 1; }\n/* Where the remote is, seen from the sofa */\n#app :focus-visible { outline: 4.5px solid var(--text); outline-offset: 6px; }\n#app #query:focus-visible { outline: none; }\n#field:focus-within { outline: 4.5px solid var(--text); outline-offset: 6px; }\n:is(#songs, .tracks, .strip, .wall) li:focus-visible { outline-offset: -3px; background: rgb(255 255 255 / 0.13); }\n#songs li:focus > span { opacity: 1; }\n#lists > button { border-radius: 21px; }\n.paper li button:focus-visible, .chips button:focus-visible { outline-offset: -3px; }\n/* The TV has an older engine, which knows only this way to hide a scroll bar. */\n#selah ::-webkit-scrollbar { display: none; }\n/* A place that is not seen costs nothing, also while the light of the room changes. */\n:is(#home, #search, #library)[inert] { content-visibility: hidden; transition: opacity 0.3s, transform var(--move), visibility 0s 0.4s, content-visibility 0.4s allow-discrete; }\n.row:has(#closing) { display: none; } /* there is no clock to go to */\n" }));
document.body.insertAdjacentHTML('beforeend', trust("<div id=\"selah\" class=\"empty\"><div id=\"veil\" aria-hidden=\"true\"></div>\n<div id=\"splash\" aria-hidden=\"true\"></div>\n<div id=\"splash-light\" aria-hidden=\"true\"></div>\n\n<div id=\"app\">\n  <canvas id=\"light\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n  <div id=\"shade\"></div>\n\n  <header>\n    <div class=\"win\">\n      <button type=\"button\" class=\"close\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 5l14 14M19 5L5 19\" /></svg></button>\n      <button type=\"button\" data-do=\"maximize\" aria-label=\"הגדלת החלון\" title=\"הגדלת החלון\"><svg viewBox=\"0 0 24 24\"><rect x=\"5\" y=\"5\" width=\"14\" height=\"14\" rx=\"2\" /></svg></button>\n      <button type=\"button\" data-do=\"minimize\" aria-label=\"מזעור\" title=\"מזעור\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 12h14\" /></svg></button>\n    </div>\n    <button type=\"button\" id=\"return\" data-do=\"return\" aria-label=\"חזרה למקום שממנו באת\" title=\"חזרה למקום שממנו באת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg><span dir=\"auto\"></span></button>\n    <nav aria-label=\"מקומות\">\n      <button type=\"button\" data-view=\"home\" aria-current=\"page\">בית</button>\n      <button type=\"button\" data-view=\"now\">מתנגן</button>\n      <button type=\"button\" data-view=\"library\">הספרייה</button>\n      <button type=\"button\" data-view=\"search\" aria-label=\"חיפוש\" title=\"חיפוש\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.500 4.500\" /></svg></button>\n    </nav>\n    <div class=\"win\">\n      <button type=\"button\" data-do=\"settings\" aria-expanded=\"false\" aria-label=\"הגדרות\" title=\"הגדרות\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 7h9M19 7h1M4 17h1M11 17h9\" /><circle cx=\"16\" cy=\"7\" r=\"2.600\" /><circle cx=\"8\" cy=\"17\" r=\"2.600\" /></svg></button>\n      <button type=\"button\" data-do=\"mini\" aria-label=\"נגן קטן\" title=\"נגן קטן\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"2\" /><path d=\"M7 12h5v4H7z\" /></svg></button>\n    </div>\n  </header>\n\n  <section id=\"home\" class=\"view\">\n    <div id=\"hero\">\n      <div id=\"hero-picture\" aria-hidden=\"true\"></div>\n      <div id=\"hero-text\">\n        <small id=\"hero-label\"></small>\n        <h1 id=\"hero-title\" dir=\"auto\"></h1>\n        <p id=\"hero-artist\"></p>\n        <div class=\"row\">\n          <button type=\"button\" id=\"hero-play\" data-do=\"playHero\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M8 5v14l11-7z\" /></svg><span>נגן</span></button>\n          <div id=\"hero-extras\"></div>\n        </div>\n      </div>\n    </div>\n    <div id=\"rows\"></div>\n    <div id=\"offline\"><p>אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב</p><button type=\"button\" data-do=\"againHome\">לנסות שוב</button></div>\n  </section>\n\n  <main id=\"now\" class=\"view\" inert>\n    <div id=\"empty\">\n      <h1>מה שומעים?</h1>\n      <p>פשוט תתחיל להקליד שם של שיר או אמן</p>\n    </div>\n    <div id=\"wall\">\n      <div id=\"halo\"></div>\n      <canvas id=\"floor\" width=\"32\" height=\"18\" aria-hidden=\"true\"></canvas>\n      <div id=\"stage\"></div>\n      <div id=\"subs\" aria-live=\"off\"><div id=\"sub\" hidden><p></p><i></i><i></i><i></i><i></i></div></div>\n      <div id=\"offers\" role=\"group\" aria-label=\"מה אחרי השיר הזה\" inert></div>\n      <output id=\"flash\" aria-hidden=\"true\"></output>\n    </div>\n    <button type=\"button\" id=\"upnext\" title=\"לתור\" hidden><small>השיר הבא</small><b dir=\"auto\"></b></button>\n    <div id=\"lyrics\" aria-label=\"מילים\"><div id=\"lines\"></div></div>\n    <div id=\"about\"><span></span><button type=\"button\" data-do=\"wordsSooner\">להקדים</button><button type=\"button\" data-do=\"wordsLater\">לאחר</button><button type=\"button\" data-do=\"wordsAgain\">לבחור שורה מחדש</button></div>\n    <section id=\"deck\" aria-label=\"מתנגן\">\n      <div id=\"names\">\n        <h1 id=\"title\" dir=\"auto\"></h1>\n        <p id=\"artist\"></p>\n        <div class=\"feel\">\n          <button type=\"button\" data-do=\"like\" aria-label=\"אהבתי\"><svg viewBox=\"0 0 24 24\"><path d=\"M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z\" /></svg></button>\n          <button type=\"button\" data-do=\"keep\" aria-label=\"הוספה לפלייליסט\"><svg viewBox=\"0 0 24 24\"><rect x=\"3.500\" y=\"7.500\" width=\"13\" height=\"13\" rx=\"3\" /><path d=\"M8 4h9.500A2.500 2.500 0 0 1 20 6.500V16M10 11v6M7 14h6\" /></svg></button>\n          <button type=\"button\" data-do=\"dislike\" aria-label=\"לא אהבתי\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M7 4v10.500M7 14.500l4 6c1.600 0 2.500-1 2.500-2.500V14.500h4.700a2 2 0 0 0 2-2.400l-1.300-6.500A2 2 0 0 0 17 4H7M3.500 4H7v10.500H3.500z\" /></svg></button>\n        </div>\n      </div>\n      <div class=\"time\"><span id=\"passed\">0:00</span><input id=\"seek\" class=\"line\" type=\"range\" min=\"0\" step=\"1\" value=\"0\" aria-label=\"מיקום בשיר\"><span id=\"total\">0:00</span></div>\n      <div class=\"controls\">\n        <div class=\"tools\">\n          <button type=\"button\" data-do=\"sing\" aria-label=\"מילים\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 6h16M8 11h12M4 16h9\" /><circle cx=\"17.5\" cy=\"17\" r=\"2.2\" /><path d=\"M19.7 17v-5\" /></svg></button>\n          <button type=\"button\" data-do=\"subs\" aria-label=\"כתוביות\" aria-pressed=\"false\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"14\" rx=\"3\" /><path d=\"M7 15h3.500M13.500 15H17M7 11.500h6M16 11.500h1\" /></svg></button>\n          <button type=\"button\" data-do=\"big\" aria-label=\"מסך גדול\"><svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg></button>\n        </div>\n        <div class=\"transport\">\n          <button type=\"button\" data-do=\"back\" aria-label=\"הקודם\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 5.500v13l9-6.500zM16 5.500h2.400v13H16z\" /></svg></button>\n          <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n          <button type=\"button\" data-do=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n        </div>\n        <div class=\"volume\">\n          <button type=\"button\" data-do=\"sound\" aria-label=\"צליל\" aria-expanded=\"false\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 4v6M6 14v6M12 4v2M12 10v10M18 4v9M18 17v3M4 12h4M10 8h4M16 15h4\" /></svg></button>\n          <button type=\"button\" data-do=\"mute\" aria-label=\"השתקה\"><svg viewBox=\"0 0 24 24\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19z\" /><path class=\"if-heard\" d=\"M15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /><path class=\"if-silent\" d=\"M16 9.500l5 5M21 9.500l-5 5\" /></svg></button>\n          <input id=\"volume\" class=\"line\" type=\"range\" min=\"0\" max=\"100\" aria-label=\"עוצמה\">\n          <output id=\"percent\" for=\"volume\"></output>\n        </div>\n      </div>\n    </section>\n    <aside id=\"panel\" aria-labelledby=\"panel-title\">\n      <header><button type=\"button\" class=\"leave\" data-do=\"closePanel\" aria-label=\"חזרה\" title=\"חזרה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 12h13.500M12.500 5.500 19 12l-6.500 6.500\" /></svg></button><h2 id=\"panel-title\"></h2><button type=\"button\" id=\"help\" data-do=\"keys\" aria-expanded=\"false\" aria-controls=\"keys\" aria-label=\"מקשי קיצור\" title=\"מקשי קיצור\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"2.500\" y=\"6\" width=\"19\" height=\"12\" rx=\"2.500\" /><path d=\"M6.500 10h.01M10 10h.01M14 10h.01M17.500 10h.01M8 14h8\" /></svg></button></header>\n      <section id=\"sound\">\n        <canvas id=\"wave\" aria-hidden=\"true\"></canvas>\n        <div class=\"presets\" id=\"presets\" role=\"group\" aria-label=\"סוג הצליל\"></div>\n        <div>\n          <h3>מנגן דרך</h3>\n          <button type=\"button\" class=\"device\" id=\"device\" aria-expanded=\"false\" aria-controls=\"devices\"><i></i><b dir=\"auto\"></b><span>החלפה</span></button>\n          <div id=\"devices\" hidden></div>\n        </div>\n      </section>\n      <section id=\"settings\">\n        <div class=\"status\" role=\"group\" aria-label=\"מצב האפליקציה\">\n          <button type=\"button\" id=\"status-ads\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg></i>פרסומות</button>\n          <button type=\"button\" id=\"status-link\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5.500\" width=\"18\" height=\"13\" rx=\"4\" /><path d=\"M10.200 9.200v5.600l4.600-2.800z\" /></svg></i>YouTube</button>\n          <button type=\"button\" id=\"status-card\" data-level=\"unknown\"><i><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M11 5 6.500 9H3v6h3.500L11 19zM15 9a4.200 4.200 0 0 1 0 6M17.800 6.200a8.200 8.200 0 0 1 0 11.600\" /></svg></i>סאונד</button>\n        </div>\n        <div id=\"trouble\" role=\"status\" hidden><p></p><button type=\"button\"></button></div>\n        <div class=\"rows\">\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"4\" id=\"orb\" /><path d=\"M12 2.500v2M12 19.500v2M2.500 12h2M19.500 12h2M5.300 5.300l1.400 1.400M17.300 17.300l1.400 1.400M18.700 5.300l-1.400 1.400M6.700 17.300l-1.400 1.400\" /></svg><span>אור נושם</span><input type=\"checkbox\" role=\"switch\" id=\"breathe\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><span>דילוג אוטומטי</span><input type=\"checkbox\" role=\"switch\" id=\"skipping\"></label>\n          <label class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"8\" y=\"4\" width=\"13\" height=\"9\" rx=\"2\" /><path d=\"M5 8v6a2 2 0 0 0 2 2h9M2.500 12v5a2 2 0 0 0 2 2H12\" /></svg><span>הצעות בסוף השיר</span><input type=\"checkbox\" role=\"switch\" id=\"offering\"></label>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"5\" width=\"18\" height=\"12\" rx=\"2\" /><path d=\"M8 21h8\" /></svg><span>איכות</span><div class=\"choices\" id=\"quality\" role=\"group\" aria-label=\"איכות הווידאו\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"16\" rx=\"3\" /><path d=\"M9.500 9.500l5 5M14.500 9.500l-5 5\" /></svg><span>כפתור ה־X</span><div class=\"choices\" id=\"closing\" role=\"group\" aria-label=\"מה קורה כשסוגרים את החלון\"></div></div>\n          <div class=\"row\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M3.500 12h17M12 3.500c5 5 5 12 0 17M12 3.500c-5 5-5 12 0 17\" /></svg><span>שפה</span><div class=\"choices\" id=\"language\" role=\"group\" aria-label=\"שפה\"></div></div>\n          <div class=\"row\" id=\"account\" hidden><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"8.500\" r=\"4\" /><path d=\"M4.500 20c.8-4 3.700-6 7.500-6s6.700 2 7.500 6\" /></svg><span>חשבון Google<small id=\"account-name\" dir=\"auto\"></small></span><button type=\"button\" id=\"account-do\" data-do=\"account\"></button></div>\n        </div>\n        <ul class=\"numbers\">\n          <li title=\"שירים בלי פרסומות\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 3l7.500 2.800V11c0 4.800-3 8.300-7.500 10-4.500-1.700-7.500-5.200-7.500-10V5.800z\" /></svg><b id=\"count-songs\">0</b></li>\n          <li title=\"זמן שנחסך בדילוגים\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M4 6.500l7 5.500-7 5.500zM13 6.500l7 5.500-7 5.500z\" /></svg><b id=\"count-time\">0:00</b></li>\n          <li title=\"שירים ששמעת\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"8.500\" /><path d=\"M12 7.500V12l3 2\" /></svg><b id=\"heard-count\"></b><button type=\"button\" data-do=\"forget\" aria-label=\"ניקוי הרשימה\" title=\"ניקוי הרשימה\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M5 7h14M10 7V4.500h4V7M7 7l.8 12.500h8.400L17 7M10.500 11v5M13.500 11v5\" /></svg></button></li>\n        </ul>\n        <ul class=\"keys\" id=\"keys\" hidden><li><kbd>רווח</kbd>עצירה</li><li><kbd id=\"key-next\"></kbd>קדימה בשיר</li><li><kbd id=\"key-back\"></kbd>אחורה בשיר</li><li><kbd dir=\"ltr\">↑ ↓</kbd>עוצמה</li><li><kbd>Backspace</kbd>חזרה</li><li><kbd>גלגלת</kbd>שיר אחר</li><li><kbd dir=\"ltr\">Shift + ← →</kbd>שיר אחר</li><li><kbd>גלגלת על הכתוביות</kbd>הגודל שלהן</li><li><kbd id=\"key-type\"></kbd>חיפוש</li><li><kbd dir=\"ltr\">Shift + Enter</kbd>מהחיפוש לתור</li><li class=\"again\"><button type=\"button\" data-do=\"tips\">סיור קצר</button></li><li class=\"credits\" dir=\"ltr\">SponsorBlock · LRCLIB · uBlock Origin · Electron</li></ul>\n      </section>\n    </aside>\n  </main>\n\n  <div id=\"dock\">\n    <button type=\"button\" class=\"peek\" data-do=\"openSong\" aria-label=\"לשיר שמתנגן\" title=\"לשיר שמתנגן\"></button>\n    <button type=\"button\" class=\"leave\" data-do=\"closeDock\" aria-label=\"לעצור ולסגור\" title=\"לעצור ולסגור\"><svg viewBox=\"0 0 24 24\"><path d=\"M6.500 6.500l11 11M17.500 6.500l-11 11\" /></svg></button>\n    <p><b id=\"dock-title\" dir=\"auto\"></b><small id=\"dock-artist\"></small></p>\n    <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n    <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n  </div>\n\n  <section id=\"search\" class=\"view\" inert>\n    <label id=\"field\"><svg viewBox=\"0 0 24 24\"><circle cx=\"11\" cy=\"11\" r=\"6.5\" /><path d=\"M16 16l4.5 4.5\" /></svg><input id=\"query\" type=\"text\" placeholder=\"מה שומעים?\" autocomplete=\"off\" spellcheck=\"false\" aria-label=\"חיפוש\" dir=\"auto\"></label>\n    <div id=\"kinds\" role=\"group\" aria-label=\"מה לחפש\"></div>\n    <button type=\"button\" id=\"who\" hidden></button>\n    <ul id=\"results\" role=\"listbox\" aria-label=\"תוצאות\"></ul>\n    <div id=\"page\" hidden></div>\n  </section>\n\n  <section id=\"library\" class=\"view\" inert>\n    <div id=\"lists\"></div>\n    <ul id=\"songs\"></ul>\n  </section>\n\n  <div id=\"tip\" role=\"status\" hidden></div>\n  <div id=\"sheet\" role=\"dialog\" aria-label=\"פלייליסט\" hidden></div>\n  <div id=\"tour\" role=\"dialog\" aria-label=\"סיור קצר\" hidden></div>\n  <div id=\"toast\" role=\"status\" hidden></div>\n  <div id=\"lost\" role=\"status\" hidden><span>כרטיס הקול התנתק. ממשיכים כשהוא חוזר</span><button type=\"button\" data-do=\"otherDevice\">לבחור אחר</button></div>\n\n  <div id=\"small\">\n    <div class=\"row\">\n      <button type=\"button\" data-do=\"mini\" aria-label=\"חזרה למסך המלא\" title=\"חזרה למסך המלא\"><svg viewBox=\"0 0 24 24\"><path d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\" /></svg></button>\n      <button type=\"button\" data-do=\"close\" aria-label=\"סגירה\" title=\"סגירה\"><svg viewBox=\"0 0 24 24\"><path d=\"M6 6l12 12M18 6L6 18\" /></svg></button>\n    </div>\n    <div class=\"row\">\n      <p><b id=\"small-title\" dir=\"auto\"></b><small id=\"small-artist\"></small></p>\n      <div class=\"row\">\n        <button type=\"button\" data-do=\"play\" class=\"play\" aria-label=\"נגן או עצור\"><svg viewBox=\"0 0 24 24\"><path class=\"if-paused\" d=\"M8 5v14l11-7z\" /><path class=\"if-playing\" d=\"M7 5h3.600v14H7zM13.400 5H17v14h-3.600z\" /></svg></button>\n        <button type=\"button\" data-do=\"next\" class=\"next\" aria-label=\"הבא\"><svg viewBox=\"0 0 24 24\"><path d=\"M18 5.500v13L9 12zM5.600 5.500H8v13H5.600z\" /></svg></button>\n      </div>\n    </div>\n  </div>\n</div>\n\n</div>"));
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

const INTRO = ["data:image/webp;base64,UklGRkocAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCCECwAAMAcBnQEqOAQ4BD5JJJFGoqIhoSAIAFAJCWlu4XdDTtBcswB//9n+f9itLzpQP/9v7/WAT2Ae+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvrN+fojrJtsBVk22AqybbAVZNToA1kgWS7Xi5OQ99snIe+2TkPfbJyHvtk5D32yc4iLlatW5teLk5D32ych77ZOF8iIHk5D32ych77ZOQ99srVq3NrxcnIe+2TkPfbHQUIuTkPfbJyHvwBAPfbJyG/vIW28XJyHvtk5D32ycibS7Xi5OQ+BASKBteLzL9PbJ2lbm14uTkPfbJyHvtoRLk5D32rJCe8paVAsl2vFyciiRaVAsl2vFych77ZOuJOQ99snXFqXtdEF2lQLJdrxdIJfS7Xi5OQ99snIe/YLOIi5QMvnW517D+GdRAwD32ych77kfnk5D32ych77ZOQ99snIe+2TtK3Msy5E4BtDCu0qBZPQ25teLk5D32ych77ib7ZOQ99xN9ssuiyPh8vfbMZae2kEvpdrxcnIe+2TkPfntPbJyHvz2ntk77HzK7pbqMcILxI4RFUuTkPfbJyHvtk5D4YrT2ych8MVp7ZOQCEi8O2HRCYEO82vFych77ZOQ99spnQIB77ZOuJOQ99sr0IgnpdrxdCJcnIe+2TkPfbJyHwxWntk5D4gMqBZLteR2ntk5IarIe+2TkPfbJyHvtlM3k5D32ymbych77VkRHCC7SpAh77ZOQ99snIe+2Tk6LAPfbKBtilpUCtJYLLUogWelLk5D32ych77ZOQ+GK09uZfp89p7ZMSKDPJyHvt0rSC7SoFku14uTkPfYNN4t9LteLk64k4/kUXUWlQLLUpIgHvtk5D32ych77ZOuJOQ99sn+5jO68SJXCC7SoFku2wMUQLJdrxcnIe+2TkPfbJyHvuJvSnlECyXa8XJyKJFpUCyXa8XJyHvtk67BAPfbJxnxeqLU/T2ych77ZOcRJoEXJyHvtk5D32ych+zfp7ZOQ3qxgnpnk5D32ych78EV5tza8XJyHvtk5D357T2ych77ZOQ99snIe+2TkP2b9PbJyHvtk5D32ydcSch77ZOQ99snIe+2TkPfauwLyQ99snIe+2TkPfbHNSFy+l2vFyckABtza8XJyHvtXTtPbJyHvtk5D32ych1HtFhM2vFych77ZjLT2ych9FU0uuych77ZOQ99snIe+2qKmSlsOiC7YdEF2lQLJdlomwXaVAsl2vFych77ZORAWFQlGTFKzYomT4IuLyjS1jxDrpnr9Dd56ip+89RQr32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ycKAA/v/kv4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABDr/HP+Vc9Pu84VyxMtbtwoc285IkfI+0/ZAP3872wPuVhBLMzD2wS1BFKmvBKKtORr2gKb1QBTeedfqn+Jq0hbgnN30X+pllsKEOWXN0/8DwtMADYWJC4eP6rlgKDZ1vtxVc1yeJY0gANiXhXmbARWpnouhTm5vIyaIacutzAiXAbOWbw+VEol+x2ZL1LYnwzeHLZqnCtU0QIEObtIn63BPEVrhRKrC5RYs0NOE9gaPauW4yihoAaU3g5DHgOqcn2Dy2aMYVDftLzbNgk/zQpurM04HrpqGSRHAObzDTN3/xQ2WzXZG0rvdBAB1LYQFwlezmrIT/s6821kxHd3tkYODSssnBKXt3PqneBvPcCKdznkcVZFcXkhIGR6XVNWfcSUCzYeozaJRs+gERwzd5LD2L3bW9wOksfPjPgniWUgDFe2bBAaOkjiMcqz5TM1aZ3owA9ya/7fdm7b/bcHfu/0pTdgiUtTUArQLO74KOekt/Jdd4oeJ6FUTwHVYa9ErkCIyYoOT/J1ZFOv3OyjRbo0tQ6dVd+FAtsyd7A6T6CytC1WjHY+oIquarakI2tlyqrSGIEM7hZcaaqqJRjJxAL3qz05YLA1sAgfZRMuBuUTqKYKUchOOJVnfJb+V0XF2AHPslhJVyF1SsOCC9RQy3w7xl2c1oCCWtWAIBAFkF3fVJmfYn8IkmU34NS2iLiDGYSlN8VJsIKd+2Sa2XQqUHFc2xUOrvD7ECJnVjPGqKhPHY0KZYGqgcEF/3+cQt2So+C7iAyZ0y8mCM5GGb55usVYJy7wYae0BcBwdx2AQMA/EoUJmCDjxLpFqrWQMKiuKtdlowv1BvsQ0HAU8tu09aB4wErRzDwR3bgvts7gw/GHJYyrixhdn7CcPhxjcMsX3M73T4lgA+Cn4FT+o9sMyDpAi84ndtAt99dFA++uxJUwIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","data:image/webp;base64,UklGRnwfAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCC2DgAAsCUBnQEqOAQ4BD5JJI9GoqIhISA4CChQCQlpbuF2j9+HgRfSsu3l0GQBkKrpzz9S6cML/8/++ZsjKQ/8f7cuAZ8bEXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5YBrqb3EXlgGupvcReWAa6m9xF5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","data:image/webp;base64,UklGRsgjAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCACEwAAsEABnQEqOAQ4BD5JJJBGoqIhoSBz2ChQCQlpbuv/wIEvxs526zPSQPBXC6hg82O+deG8pfszeo/xCf1S9QD9AOoN+xnrO+kj/0+oB/z/4B1wHoAdKz/evNL1eP0EpXfCz/R1lk0Tx9ag/SD9HoDEe801nTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOBBKk/kXtqBgEU0APPRfXSQMsS9wKIz4mms6dOnTp06dOnTp06cB0PZyhH4enVZ/VEO4095prt8YnvNNZ06dOnTp06dOj7lDjMyNG801nTo/npVfTAQYk30wD3mms6dOnTp06P5ruVEo80u4V33VeALjkfJbAPeT0GaewD3mms6dOnTp06dQMod/g4cnZSTNPjhWoWwvynTp06hLlAPeaazp06dOnTp2COWLaqLoDwwXlUOgEh5+cA52YOHrNvE0YDR/g78POMoC11V9MA95prOnTp06dk4h3ZaNGqugbv35xCI2q9VQuSgtcMggWj3DgACecHtBX/3QS5rly4Paa1bCNKHtNZ06dOnTp06dg5Yd8eOYFwXd6KyTRH5za3gP0yXcT4Zj8H2o+pLGgT6IeBhwQsZnFlihG2b0g9prOyggHvNNZ06dOnTp06b9RLDmhQ3kAGtp78IVRISPpdK6oGj92DfYAs6rrLsKK4GydZUZeTYw84x+f7v9KHtNzsA95prOnTp06dOnUDKHdl5rEqXihGJDstD/0tMzRkxyDU/cL3B142CvXqRPbUTAN6QcQqnKehKyL2IZprOrLLaUPaazp06dOnTp1A6PKqPxO+eqEYkJISQmZolFt0khYWoMhKWu9eDiNo5THsZsUM3lGrbqGXGxQHF5pudgHvNNZ06dOnTp06fujsqojXkffa2nuooF1vJGZqI/Hhvd5Ij/xLGS3nfSUH8jFp+rN3GnvYE7jT3mms6dOnTp06hKGohKHygZdA/utbawLreSK6rvwRISQkfjw3tCGodTeRTK3VuHpzBxNtRVfTAPeaazp06dQMwKp8/5KhUVCL23kiQmZojw3u8hHhvd5IzfIHIV6eeCpheaazp06dOnTp06dg7jT3k4IAEoRI8LfJCSEzNRISQkhJCZv1HjmwUEEf6hLlAPeaazp06dOnTp2UEA96ET/AaXK06VKmJB2nuony1QLbI8N7vJEhJCR+PLezJBbeHnGdkzp06dOnTp06dOnTo739MCBlaeR0IvbeSJCV2c9RdT3UUC6M8fixmX/d/uWL8Ep0095qYCAe801nTp06dOnTqB2Ae9DJV63DW28lsxdcE03jZ45vRU/x4802IBEkCC0kn0wD3nF8oB7zTWdOnTp06dOwdxp7pmVh1CMxXlz3UUC63kjMyzzB/DzxpNw3OgjSqtZs9MA+Im+mAe801nTp06dOnYPaz3U9/UNvkChGJDstD/0pFJO7fZkePMm8EmQKJ9y37jT3nF8oB7zTWdOnTp06dOwpkHuq85D9Atz/aHWgujMyGcrif6dr+sCp7wiVurZzZ/1FV9MBa6q+mAe801nTp06dOyggHvb9MJpgZEU/VCl36GFxFp0KxTBAclogOLzTWsstpQ9prOnTp06dOnUDsA95qnN9r/riOJXTtV2ejzTWdOoS5QD3mms6dOnTp06cjA1LzUA95peCr9LW5n+/ZS6azp06QAHslV9MA95prOnTp06Wiqafd7pRR+mnCrR/vb2ywPeaeUoXEEygHvNNZ06dOnTp05GBqW3rsnTqHqP9kBdhyEYstqgHvzNO6AEygHvNNZ06dOnTp06ipoWnvNOXXDBNtUn5N9p9c7JweCeDzjKAe801nTp06dOnTtovqzLFKiKEvez7WguFiRs7N16fsz707apP5FCXvRReaazp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06b4AAP7/0p8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAqEcvk8fMCVHeWBGaBuzEOwU35I8WZsj8+AbSEhhSYDARwndjYQIfc1WrtVXnXgmD1YDlHSTfu5cacgfO0LayLTRzGh97u5TXz/mevO06xN+onuiXPqr6e5E3xgBL2XBaUtld6RzhO96vPZh3XYVYpKLv8fkOhaeeN4y26eHbCA6CugLSPYQ+jve+agWBKyqPQqZFHqRShOBlmIkIE+hvkG9yZGmbw2AupdWPTPh1YYz0nPWJQuPHVM9X/89ufzl/dMZNiGfgEzTxDsWcGWMXb4vpicO1H9K8tPokKFWZ7osmzHdTsxAQOXEeLjBp6b8ndTqdl9MgMNs04z9C50df97ksraMngZaPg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","data:image/webp;base64,UklGRgwrAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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6dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTfVE6jhO2k8vY/9p7kjNcFJXkNDymO1PobXIc8fU/bhZ6dtdHqeA9fYzmnsWdOnTp06dOnTp06b7i5O2fHC78Q0e9i1aurSykRzg5DNT5vqFbXlNRVfT6hjUSrzT2LOm+y0cFnW49qYreWRhgyMYKELeeqb/e5vNPZlNRVfT6hjUSrzT2LOJYK5gCrkmmTUSaNRMhdCKTLHvdlM1KWUMaixCqvp9QxqJV5p7FnTmgeTGdFUVXzA1GIo9EkMCBa+CJV5p7FoS5QxqJV5p7FnTp06cyLgQIvfrfRXaukL15pRoCAUvAQfEy2rrTVxpFYugGM5OHkmIZq6uqvp9QxqJV5p7FnTm4YIGG7iuSuJWmg1LGeLZdACGm3gZDdqAX4JJVzC+JdfFBDfVzK0jlV8SZiGaqX5QxqJV5p7FnTp06cqkAVopW216b6iOIKwpHziVIw4CgBAyEjtyysfs5IQGKBn1sDkMjWV99Z6wyRyZkCkEMaiVeaexZ06dOnR24np9oCzhHjPVWHupqkbNDP/de6t95+3QXONfhkk9uRyYBl9DGa7GHcCgZlUMENgVfT6hjUSrzT2LOnTDwZkwMqzD/8xUGUSUU2lJCR+PDp8komc60E+VMD4oiXe0/mBUFNDYI8ZaU3RJkyY5FSZHuTMc7NCzp06dOnTp06dOnYeZHn2ofM8gFgwnU5DG3kPdRQmb29qOEpq24tULG8p/THvQuENsZQ8GCToB9dvBd9A3v2SMtyYjVgVfT6hjUSrzT2LOnUDvor9AmJGrgwid27yHuooSQmb2/uqxSDR5aAymy3BhTTvG28HLYVX87A+JCau6CDU3q6hVZBJmPwCsoY1Eq809izp06dQOzfiTIDNyAcnb8oXkvJeTBSrePDe1an1ceG9qYl4ip25Xt0hjIGCGbGqUhzBCKA0Y3ETd2ZUuz4GVX0+oY1Eq809i0DQNURuNQdFcQ7FNx917r3X0eekkJH48N77r3Vb1LV+Nj0DQfJUlnZZm8YOwM1UvyhjUSrzT2LOnTp05GHyTaQjoYjbBQU0UypISQkhM3t/dP0/nsceG9917r3Qcr/+w/dhpCwiomoM2Ga+YYolXmnsWdOnTp06dh7DrlA2AVJRTKkhJCSEze3q1PrSQkhI4krvYufB139wwbueuFDcQ2I/Zp7FnTp06dOnTp06geJaNy2YqFe7rdu8l5LyYKVckhI6dxG9/EHVSxfHgnL6oL6ZZlsiMB6PYs6dOnTp06dOnZWUKbf1yr1uqN27yXkvIe6kPQN2PHQEmp4/nSUFyhMIN7uXPjMmZAtCqDwrlV9PqGNRKvNPYs6gok28Gq5iGp7xbPWxa8noYkJXZz0Tsr/lZqVhH+rcaNID/3jtfbO0QzKn6c/UMaiVeaexZ06dOoKFwzNnCq6bCoA4PE4Me7NI6dpz3wtVDfWrycbw387F5ouewhmZRT1unTp06dOnTp06dOoKLaUs3T8ehYsQeo/yuNreNkjQygND16B7yzrgqW/lFM/N9/JmIZqpflDGolXmnsWdOnTpzPPlCRm8yhPkiBq0JQl3wvBYRMwSuy1FZRLcrL5+XDMyZiGavkhqg2Sc0+oY1Eq809izp01Gop/XXKbRASQPq6Td6EVekJfBuvJjqXOfBENEKpW6dOnTp06dOnTp06YE2Arrgc058ak+jMse7DYb0YpD0Y/hQlUQzLYTJmJk4gGX8oY1Eq809izp06dOLRdEDuSiy4B2ZM+4EnxIiz9Y5fRMypiGZlBni0aIlXmnsWdOnTp06dOss9mTMhaUlLuePJj5JofmTMQzMoMFIAOiq+n1DGolXmnsWdO0mlo4gvtxy7IOR7DezJ+0z+zUUIa1SGpM5KvNPYs6dOnTp06dOnTuVj7Pv7I43SM09qj0e31YFB1tGXPake90dD2k0uANPLqWfKp5QOjL2fz9UQIcgPnwZxTR9ZgpOSLJms6OxDpDvZfYmr/a8vIoS+CttdJC/1bRVfT6hjUSrzT2LOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dN8AA/v9OqgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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","data:image/webp;base64,UklGRiQxAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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y5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5cuXLly5WU0E61pBuUpBw3HZJh8jucN2/A5ZOnuUGJoHtEiz5dQCqbMDlnw4G9RANe1AKpswOXUAqmzA5dPpFIxLDAW4qlND0pJ1TSJ+2xdU9SQIECBAgQIECBAgQID4h1Pfa/pzJfe3P5kpsFo7+g3g4Hhqpost4tQ1aDGHSyW7e0a+WiJXW2oaw0cWUECBAgQIECBAgQIECAlg+/5i1g2KQIOGfrh8TuyqH9oNrpYFHPbcUt1svAAPx2DJ+iQlie9JAgQIECBAgQICVJyhkS7ZptcTy3W1ApTf/5t/n+XrG2GRAFKe9JJD/dcyr2Bd2TGgQIECBAgQIECBASlcexlSHPe/a0ldRGNYzxq/Xj6Atv5dtt6zgsVJPv9ELwxlp06dOnTp06dORLDBI70vHp3Gf+zihhnDSgjws1HVALDpAeJBkflQjSmZsBVfmIgLvS0q4eNAgQIECBAgQIECAlSDlSmACqG3+BDsBh/KJqf6o5x6rwFN1xWUAoWO439fuCSdvFD9VZVutV9kTs7eaShIGNAgQIECBAgQIEB96vbsfzbLYuNcz2PEO4hgY9JLsMiVgtOqfAylr3oLvya0y7ZGNQSiXI1iiuYJYoKSJEtcdE96SBAgQIECA+Ls37M/153VWGzgYBdhD1eSy07a+9sBhH0Zi8Y8IDyIAVRI0NJZa98wNMejWk1a46J70kCBAgQIEB8ObhmbEcpyt+taJUPWP55WfHFKCpk/Ut01VtABKakyt8t0fCl/RtQXX5TVihPa4bXmby5cuXLly5cuXLlys09MWspmIf43GKVwMgIYASE5gedc48rFnyBjOZcCNDA+p8AQJWp0R+z3aJkQKAGN1fQAfLkxTfsUMDfPU6DiqgtOnTp06dOnTp0rLMVREd6yt45kUw3mYQ91FGCoHN4884/cKm8WLYtSIhC9StMGHdZoJ9p8feAfmsAKKwL0lXP9x+RBpZadOnTp06dOnTp05Edt9x4cx3x8Srhsf92LSqJOcEmEPdSHzP4XCEGEN6rWmEb+c7KaTyPg/QUp5zrfZGXZq88HrrR9dwEb9cMZadOnTp06dOnSssNaAwbbikpv4erysJgqDO1wRsDCowl+K6dyZ1hoE81chHAsaRxEKJ9SXLly5cuXLly5cuXCv4gCLNGpTLULK+SYTthLys+OeIKCNgYVGEvJYGFIaufQ/ah4seFX3ug6S7+ggQIECBAgQIECBAfDmwDd3zOh9rs8aGRM4GHr0Rdw0XcC4HhvgPDfNHHAtf/F9Cs4l8X+J2fPiNVnBpHJP9wxlp06dOnTp0qyktkxzV6k6taTwKJRYXcEmRTi7HrYlGDbBP98onDleF6IAb9JU5fINHTreuB69q/FhoLFixYsWLFixYsWDlvUeS+f2pRd0esplOzH2wl5WfHMJsEwZaOqD8eASEpAsvP6H7ytmqC813HRPekgQIECBAgQEsCyG06IU/31Bqr+5Xj4Izr1u/xgSZHKdEa6w4/Ghkw//oVMlQbYeAusNKAzNAQIECBAgQIECBAgJYN3royozaouuCOxwuBaosLuMmiEe4P/SoIFwJywGYt12dji53nLapuhtZf19ynLly5cuXLly5cK/lUl/Ezi0cyVEGKh568k7paAxdHSDt3+5XX2EFOEurYvcOnprj/PDSjCwY0CBAgQIECBAgQHxEy6GhRWCyHcNKAPvws8RoOIaGz7GcEvwNOL8L7qoFql3fzt/gtEaW64Yy06dOnTp06cibbsidNcfYryG0GcWWHaJr38wxvKi/0kUsftoth/EGc9PLnYuOie9JAgQIECBAgJZiqyDssENImeh+70JuyLNhhmboX/3nn58sgphxD9QKOfmZ1QIECBAgQIECBAgQEt6mgNmxZK4LaCUFrtM5EqEvT9t6GuEn1MnmRBFDtucohlzOGbFs0wQNmuOie9JAgQIECBAgJaczbqp9gaCUBmMmKyo3HHhhLOvB6bET3pF06I/zMULH9wxlp06dOnTp06dOlZ0g034HxkQnJ7azLXL2KL/peFLc5/GKKZIA7LTpfKFBo0D4WoQIY5cuXLly5cuXLly5cuVpXtuHMHl1GAOgrPiH8vylW6GfbTerv927f+X7J6IM8Fpn3mdsDF/6DyGk2iiDr2WMR31K4A0mXTmeOkn9HnQMZ+e+K3qvck7XQ3LkiDRoPGWn999x4YsfXFMDNx54GlvrYOzY1LkqqPi/PrcbcuHcqk1ZvwuU4l3j/8immcp31l43GfT5qmPx+Px+Px+Px8FcMZadOnTp06dOnTp06dOnTyFlv+4Yy06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp06dOnTp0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","data:image/webp;base64,UklGRkw7AABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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E7B+DBGWF5IE5/6iYzH6iVvPuzZs2bNmzZs2bNmx+sQZnA5hJQO5roAwQa9DWBo6l1WeP7jofxv1CFn4/WTIzTfjU6JVhdZWdOnTp06dOnTp06VYkp2dOmbB05pOPFVwA0QKAuZvk0nnkCA6vWJX4dt2a6sPH7YtR8OHDhw4cOHDhw4NvNcu/1EEMglJJEaSphhEAKO0wtF83JC1LXZGTGJvxY3aYevXr169evXr169epRvlrdHMyQQeNfTR5IIdKGzsVp/O64DFYstVBzJiqrwLhw3Tnwygnxx6tfXoTIkSJEiRIkSJEiRIgOytzIN0CTANMiktKPhxUE+QIx9bdvw2mo735Zfr1+8R5KplxOAqLq9Xq9Xq9Xp0SJEiRIkL37MvIWxd8xYA5gvXcfKFtSzTf5PqpSfr3DSVhyxFTUeL2Y3mNFunTp06dOnTp06dOnSsfi7wszAfdvD7XGoKqHH9wp9ZVtqWabrB63xsFdt1MbmVhMr9GRDTrzqIw3y11qlCkMAcXDhw4cOHDX0lekPLwPBb/is8887xlSn9Xai/4nwZufE/DjZqbvwn8MnPedYPboOM/pu5v5Uce/24+FevqAIT4Z4Bld+HdHN/PjBxfuLzee8LeX1fHvhy3fpNL+hPo89q/PMe9AFNPwI4sttP7BzA2nT3WwX9CfR6Xva9XfNxulv7u+KcX/rAL4HfuPL8kf3IlA/d42nqncqzUSBOJxOJxLN+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv379+/fv3799gAP7/7DIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABO1KwJV3XrYvFSlL806ZlmERlZoyfUzCUkdA3UNauJqA2I98mLTKTLa5KOvWAbQjZOtOyTOuFSPAlpyGF9inv5pq4unrFwvATllnd9YGhiD89fbiAGkmKTPlsG/8nffhPkb1PMKagmLtouglMViowlR2qa97rWTNQM9sOqiq4JPE3FpPEirXptvOxNBoNlOV02VDv/SOvc6gatQxNIdVa1KnnvO4cI94xf2//mja2vHE48WvXH5vcXtZp6KYEVZwMDt7LSyHdm9JkA+fmNl/39SYQZ2L7nxtMEYAZnW+wdXe5Gw1itDDxpumRAyEa6uwstYgxHFV2WFvqqGQXufeR+JD0UMm6BA0xWzv0EIzcAoCRdMTKoc6Drrz8kem93UItkDZLVcmz8UtTp25cOJ1HCLD6S//4tiFZsFElkInssOnoPmLr/X7YNMGGmdT9ZZMErBv7arjDScsqsS4GYffoGp7CyF7KrJgYHdm+slWk34RQmMS/3WpTMOuV2zsVC+7L8uBQZxDhbnS2E9F+uDNEVgd7m3NhXoj6QmqPcNeyFHfsrBXBMNtT84tKQnaBr4hCo6qHXzk3KWrcpcJpqecoxgwxrE5d+udY4fovUVOcsJCSpbrOFdPCJ66bWriuKGm9KnBV5PjUEPl/5AKaO4hydF9dq/9ZCNghTNX6YT5W4B/T/Z52GCPqwZty7mIHll2wDUZ12DZrybdYfOZZTXiBVJxkey+xrHzptdId8DJW0te5Kerlprn+832Aoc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","data:image/webp;base64,UklGRm5MAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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","data:image/webp;base64,UklGRjxTAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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","data:image/webp;base64,UklGRkhYAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCCCRwAAMLoBnQEqOAQ4BD5JJI9GIqIhJiExyEDACQlpbvoVL3t7ft///p105/C5ijdX33Mjx9P42yGled5n+48yPTo+gB6eYUQm6HUDvQEyD8TOVsQE4yufX/1tvA0ypv6fWf9dK5N64z/8Fenj+0+aR03fMV+3f7He896Mv9p6gH+l89f2Tv656gH6x+tP+YHwx/3T/velV6gH//9QDqd+1P9h/Hz3Y/Vft74k/tf7XzM7/f0vQ39l3aP/AeIX7E/0X5KcNYAX60/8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C2hk/mqw2ti/fPHrsf+aq+t//y3xuf+t85oNr/BmKXmD4CotLmk16/X6/X6/X0pb3HWAJjELjALqagYMYC3mMQuMAuttELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJjELjALqagJioAAP7/9hkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAOLSNywzOMj3C+TGc11GUn3vUWzNAzZAvQpNUZPZXYNrbXtggcZNvfeO32t48DyJozh4YQq6QjDVzzaalFBX5jNvl6qHLxsyqIJj83Zr7UPpUEl5L725/qs+BX7UFqL/af+JHeOD56qpHpp9b4I+lg/XkdCV4E7PnF/YDuGzymEbWm+sXEi/HwqLeFVu0GjX/i/5N/ZRVsBHKbrYDP63WRMxHxr+w7CsU+8ChkwpJE0qZ58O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","data:image/webp;base64,UklGRv5YAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCA4SAAA8L0BnQEqOAQ4BD5JJI9GIqIhKSEw6EEgCQlpbvolrnt5vt//bps1d/K5jLVP43/a51eOj/E2QMrzvRf3W7ldOoAg4oXSn+lfmnzHeKHQA8xLMdow/9v0sP0TnwNLab+oNn/W79lLI6FmEPTx/afNL6a/mK/bL9jPek9F3+x9QD/Yel//4fZf/rnqAfrd61P5Y/DB/cf+76VHqAf//1AOpf7Wf1T8iveT9P/of9/4d/tn7jzOb8/0/Q89lfZr/E+Id7T/zP5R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","data:image/webp;base64,UklGRv5YAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCA4SAAA8L0BnQEqOAQ4BD5JJI9GIqIhKSEw6EEgCQlpbvolrnt5vt//bps1d/K5jLVP43/a51eOj/E2QMrzvRf3W7ldOoAg4oXSn+lfmnzHeKHQA8xLMdow/9v0sP0TnwNLab+oNn/W79lLI6FmEPTx/afNL6a/mK/bL9jPek9F3+x9QD/Yel//4fZf/rnqAfrd61P5Y/DB/cf+76VHqAf//1AOpf7Wf1T8iveT9P/of9/4d/tn7jzOb8/0/Q89lfZr/E+Id7T/zP5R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","data:image/webp;base64,UklGRv5YAABXRUJQVlA4WAoAAAAwAAAANwQANwQASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBI0A4AAAEkNW0bMB38WecMgIiYgGr/4duPocqXW9uSYyv6mwJcLM10V11R1f1VUMRCOIRBCiSAryEGsCJiAgQkSf//kxGRlAMwkiRF3DddEVJkNr5hCu7gCEbgAS+esEeGFP3a9YGISIvbtp1zo72/QZJJmjTNprZt27aNtbJGsbZrd+1sbds8bLth22iSzm/m9zfc1zHf8UXEBMR//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85//H++NTXzxqtypWJEhtxdrYi92W50twY93nmBK0mKv5aetQ4q9SzCldCrzqF6ZJY9C7XQEtjt7uahBQzl4P9MRYaRmeTDvRVq9op22ymCsWpO0sHdGonTYTYNSry0hgF4jVgfVYQDBMPLwsGRVaRrK2c6GnfMu624XyDSavjcLxLaaHdtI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CoSO9PEaVLrabiwgQGBXe8vg0qowK019Kd+WtQwzfd3W5OnOv6pfhCFn3JhduYrL2zGiqOFnXN91D7X2aFWvBEPRmHZ/3g9pLHRrfrsow1J3gy+PFKjLf/qLehEGqfG95p73qyr39PzexVwGrFbhpkn/XXhgKymYeXxJUuOilkGst2zTwR/+tvvk7czsf3u63eORR/bY023JOi2NbbXstt1jq7tHxxo/ZI09tkdWezTtsaclax7jOdbIsvzwSDNt27I10rhlnx6p59hjWeqHdKRxuyXJ7rYkW0djt1o9srolW2rNY2RNz1jyTOtY6rHnyOMzmn/loyPbko6l9sitkc94Rg/PkTSnx5ZHHtltn9NSj2RLVutIPe1W+6Fuje2e1v9G1vjhmZa6Lc20fCT1tGVLbctqqds9lnqs0WhsyW31tN3SeFqt/6YlqWVP9+9fP398//b1y+emZaMMcd3RcUsUay8ySLKA+hRBIHcGKklUbZIIxgJqFRYi9sq6mEygrri4WMEdRAZZe9UqciUqwFgrQQaYwUpUZUVx1SbyIwFUVUWwIhdWAgEkCsSqAEAgN8DIZHBj3VcCqH0hdiUvXiAJImJjJ5gXee11FZLFiKyMvN0QkYFagbwFMmoVwFgLi1iZwcUNIMlEVkYG177Ae4H3SN6KhR25Wci1uRNYG0zkvcAL2AFW5qqK+65IXgArgleBK3NlBcDAVVclAit2BZAooHZsEBGJYuSFyogC7qhPa7GIZKy4vX/78umTP/7/8f///uc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//+c9//vOf//znP//5z3/+85///Oc///nPf/7zn//85z//DVZQOCA4SAAA8L0BnQEqOAQ4BD5JJI9GIqIhKSEw6EEgCQlpbvolrnt5vt//bps1d/K5jLVP43/a51eOj/E2QMrzvRf3W7ldOoAg4oXSn+lfmnzHeKHQA8xLMdow/9v0sP0TnwNLab+oNn/W79lLI6FmEPTx/afNL6a/mK/bL9jPek9F3+x9QD/Yel//4fZf/rnqAfrd61P5Y/DB/cf+76VHqAf//1AOpf7Wf1T8iveT9P/of9/4d/tn7jzOb8/0/Q89lfZr/E+Id7T/zP5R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"];
const INTRO_WORD = "data:image/webp;base64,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jGHojzXFQSYh/VfWT7teoD/Ff67/wOvf+8HsIfqaPERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERBCDvvUAgLDpGRq67u7u7u7u7utG62qPi9kVliYlu6vdvAaIryIiIiIiIiIN+bZsJEY8FdVVVVVVVVVVI31UZQZdTxfe++Kx+ie2BcjOo5DYiSlu64Mt6REREREREQxVUxRUCieZJGCYlxjq+8W5hijt8NVIxyG+/DIErlQnh1ZfwnVVTP9i9Mi7XkiTuVSWVPZMkS0PszHQniw7YaWCTDC3y4bK+NCTwE4VQEJK233kd2lEr1WtD68hCqn2E7pYOPOdFcjATgDUF+qkM4tPClbgRk86+ZUfPnQTt/pooqk49CDiZZBohmXfdoAsiDfp1VUYs3zMW+ayspv7RH0RsiO9v/gczIwYCrkOLo7Uml3Kz64KVDOVa21errJOxQvUCWJ4/zVF3Qy5a3Uy6xPlEYRg2YYBNWSi4RkS8PyOln++YJxwvn6MmcapoWOfQUmBYY2MFBoyryvzxjZAb0sSQrKN2E8yJYe6Cjw4i8hRdnfzGdC2r+BI5uv9j1KzXTcNoini75rFgsBVZ++PlGLwlLqSyqSCUNB0VxdXzr6/HBnxXpL2bgk3euj/ePm2pX8BfSAsvH680spi9ZiKEVbCoQZbyJ0s2AuWm2b7q+R8eVFq5NhrQi/FmG3HSpEBomVzqljplWV2HEA6x7xZN5+nYSDKU7qbJwnFS/d8a0ehDGngjsa1GYAy0eiIliE7BwAG3Y2QWCbA2OZAtYrpoCTsmQxX4RfV/YtlH5SKKgn9VOZQYqoPhOmhZFmYz8joyZcEzfVB1cSShqabLO78Qmv6K83BD2mOURAZcktbU6YrkcHyNXr1F375tOB8UMEGBXWpPI+EFa8SpesIvYlSswCxiXKu7VRCknLrQ6e2Q17/+T2h6D+9Og6fsE/ZLILL8n7WlNlKiGcDBb7x8erbW1SIRmIL1nxidt6eRm+btXPSGvspAMPijbnbJEH7Lhf9ztWyaallt1eASOTuhta+x09vbJMSIiIiIiIiIiIiIiIXm4bVmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZmZfVfp92Bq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";

// The page of YouTube is put into the window once the first light is on. One flies in when it is
// there, and the lights have gone around.
let stillNow;
const introIsStill = new Promise((done) => (stillNow = done));
let playerCameAt = 0; // when its page was ready

// A dark light in 256 steps would show rings. A noise that is not seen itself hides them.
function grain() {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 256;
  const paint = tile.getContext('2d');
  const dots = paint.createImageData(256, 256);
  for (let i = 0; i < dots.data.length; i += 4) {
    dots.data[i] = dots.data[i + 1] = dots.data[i + 2] = Math.random() < 0.5 ? 0 : 255;
    dots.data[i + 3] = Math.random() * 7;
  }
  paint.putImageData(dots, 0, 0);
  const place = Object.assign(document.createElement('canvas'), { className: 'grain', width: innerWidth, height: innerHeight });
  const wide = place.getContext('2d');
  wide.fillStyle = wide.createPattern(tile, 'repeat');
  wide.fillRect(0, 0, innerWidth, innerHeight);
  return place;
}

(async () => {
  const splash = document.getElementById('splash');
  const light = document.getElementById('splash-light');
  const end = () => {
    stillNow();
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
  const late = new Promise((done) => setTimeout(done, 1500));
  const all = await Promise.race([Promise.all([load(INTRO_WORD), ...INTRO.map(load)]).catch(() => null), late]);
  if (!all) return end(); // the room doesn't wait for a picture
  const [word, ...frames] = all;

  // Where the button stands in the pictures, as a part of their size
  const CORNERS = [[0.419, 0.377], [0.419, 0.612], [0.63, 0.495]];
  const [midX, midY] = [0, 1].map((axis) => CORNERS.reduce((sum, corner) => sum + corner[axis], 0) / 3);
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
  'נגן קטן': 'Small player',
  'חזרה למסך המלא': 'Back to the full window',
  'חזרה למקום שממנו באת': 'Back to where you were',
  // Home
  'בית': 'Home',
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
  'עוד לחיצה אחת לסגירה': 'Press once more to close',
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
  'את החלון הקטן אפשר לגרור לכל מקום': 'The small window can be dragged anywhere',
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
  'קליפים': 'Videos',
  'הופעות': 'Live',
  'אלבומים': 'Albums',
  'סינגלים': 'Singles',
  'אמנים': 'Artists',
  'אמן': 'Artist',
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
  const all = [...known.values()].filter((song) => !isUnwanted(song));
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
  if (view === 'home' && !rowPlace('you') && key) showHome();
}

// Pictures instead of a list, so there is something to look at and point to.
function showIdeas() {
  asked = '';
  const list = byId('results');
  list.className = 'ideas';
  const row = inRow(); // only full rows
  const good = wanted(saved.ideas.songs);
  const ideas = good.slice(0, Math.max(1, Math.floor(Math.min(12, good.length) / row)) * row);
  const lately = saved.recent.filter((song) => !isUnwanted(song)).slice(0, row);
  found = [...ideas, ...lately];
  picked = 0;
  const cards = (songs, from) =>
    songs.map((song, i) => {
      const card = h('li', { role: 'option', 'aria-selected': from + i === 0 }, cover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']));
      card.addEventListener('click', () => choose(from + i));
      return card;
    });
  const title = (text) => h('li', { className: 'title', role: 'presentation' }, text);
  list.scrollTop = 0;
  list.replaceChildren(
    ...(ideas.length ? [title(saved.ideas.key ? t('לפי מה שאתה שומע') : t('להתחלה')), ...cards(ideas, 0)] : []),
    ...(lately.length ? [title(t('שמעת לאחרונה')), ...cards(lately, ideas.length)] : []),
    ...(found.length ? [] : [h('li', { id: 'hint' }, t('כתוב שם של שיר, אמן או כמה מילים מהשיר'))])
  );
}
function pickIdea(i) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  const cards = [...byId('results').querySelectorAll('[role=option]')];
  cards.forEach((card, at) => card.setAttribute('aria-selected', at === picked));
  cards[picked]?.scrollIntoView({ block: 'nearest' });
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
function extras(song, kinds) {
  return h('div', { className: 'extras' }, ...kinds.map((kind) => {
    const { label, path, run, isQuiet } = EXTRAS[kind];
    const button = h('button', { type: 'button', 'data-kind': kind, title: t(label), 'aria-label': t(label) });
    button.selahHtml = drawing(path);
    button.addEventListener('mousedown', (event) => event.preventDefault()); // the search field keeps the keyboard
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      run(song);
      if (isQuiet) return;
      button.selahHtml = drawing('<path d="m5 12.500 4.500 4.500L19 7.500" />');
      setTimeout(() => (button.selahHtml = drawing(path)), 1500);
    });
    return button;
  }));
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
    ordered.push(mine ? { ...slim(song), mine } : slim(song));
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
  byId('offers').inert = !isShown;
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
const unpack = ([id, title, author, length]) => ({ id, title, author, length });
let playlists = JSON.parse(localStorage.getItem('playlists') ?? '[]').map((list) => ({ ...list, songs: list.songs?.map(unpack) ?? null }));
let hiddenLists = JSON.parse(localStorage.getItem('playlists-hidden') ?? '[]');
let account = { isReady: false, isConnected: false, name: '' };
const coming = new Map(); // id -> whether the listener asked for it and waits

// Kept apart from the rest, which is written much more often, and as short as possible.
function keepPlaylists() {
  try {
    localStorage.setItem('playlists', JSON.stringify(playlists.map((list) => ({ ...list, songs: list.songs?.map(({ id, title, author, length }) => [id, title, author, length]) ?? null }))));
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
      const row = h('li', { 'data-id': song.id, className: 'fitting' }, smallCover(song.id), songText(names(song)), extras(song, ['take']), h('span', {}, clock(song.length)));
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
  const text = !wasTired && isTiredOf(artistOf(song)) ? t('נציע פחות שירים של {0}', artist) : t('לא נציע יותר את {0}', track);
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
  { key: 'continue', title: () => t('להמשיך מאיפה שעצרת'), songs: unfinished, least: 1 },
  { key: 'you', title: () => t('בשבילך'), songs: () => (saved.ideas.key ? wanted(saved.ideas.songs) : []) },
  { key: 'hot', title: () => t('חם בישראל עכשיו'), ask: { kind: 'list', id: 'VLPL4fGSI1pDJn40HnUeplGxSQCiEo6X49co' }, hours: 8 },
  { key: 'new', title: () => t('חדש מהאמנים שלך'), ask: askForNew, hours: 20 },
  { key: 'because', title: () => t('כי שמעת את {0}', names(lastHeard()).track), ask: () => lastHeard() && { kind: 'mix', id: lastHeard().id }, hours: 48 },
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
  if (length < LONG || !state.isReady) return;
  const others = saved.places.filter(({ id }) => id !== song.id);
  const isOver = time > length - Math.max(30, length * 0.03);
  save({ places: time < 30 || isOver ? others : [{ ...slim(song), length, time }, ...others].slice(0, 20) });
}
const placeOf = (id) => saved.places.find((place) => place.id === id)?.time ?? 0;
const isResting = () => !isStarted || classList.contains('undocked'); // nothing plays, and nothing is seen
function unfinished() {
  const last = isResting() && current() && { ...slim(current()), time: saved.time };
  return [...(last ? [last] : []), ...saved.places.filter(({ id }) => id !== current()?.id)];
}
function forgotten() {
  const lately = new Set(saved.recent.slice(0, 25).map(({ id }) => id));
  const songs = saved.liked.filter(({ id }) => !lately.has(id));
  return songs.length < 4 ? [] : songs.reverse();
}
const lastHeard = () => saved.recent.find((song) => saved.heard[song.id] && song.length < LONG && !isUnwanted(song));
function askForNew() {
  const artists = [...new Set([...seeds(), ...wanted(saved.recent.slice(0, 12))].filter((song) => !isTiredOf(artistOf(song))).map((song) => names(song).artist))].slice(0, 5);
  return artists.length ? { kind: 'new', artists } : null;
}

// --- Rows that YouTube has ---

const kept = JSON.parse(localStorage.getItem('home') ?? '{}'); // row -> { at, about, songs }
const askedRows = new Map(); // row -> when
function askForRow(row) {
  const ask = typeof row.ask === 'function' ? row.ask() : row.ask;
  if (!ask) return fillRow(row, []);
  if (Date.now() - (askedRows.get(row.key) ?? 0) < 20_000) return;
  askedRows.set(row.key, Date.now());
  const day = Math.floor(Date.now() / (24 * HOUR));
  order('row', { key: row.key, ...ask, id: Array.isArray(ask.id) ? ask.id[day % ask.id.length] : ask.id });
}
// What a row is about: when that changes, the old songs don't fit any more.
const aboutOf = ({ key }) => (key === 'because' ? lastHeard()?.id : '') ?? '';
function takeRow({ key, songs }) {
  const row = ROWS.find((one) => one.key === key);
  askedRows.delete(key);
  if (songs) {
    const good = songs.filter(({ id, title, length }) => id && title && length > 75 && length < 900);
    // Not the same first songs every day
    const from = row.genre && good.length > 30 ? (Math.floor(Date.now() / (24 * HOUR)) * 11) % good.length : 0;
    kept[key] = { at: Date.now(), about: aboutOf(row), songs: [...good.slice(from), ...good.slice(0, from)].slice(0, 30).map(slim) };
    localStorage.setItem('home', JSON.stringify(kept));
  }
  const place = rowPlace(key);
  if (place?.classList.contains('empty-row')) songs ? fillRow(row, kept[key].songs) : place.classList.add('failed');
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
  makeRow(ROWS.find(({ key }) => key === near[0]));
  near.shift();
  if (near.length) requestAnimationFrame(makeNext);
}
// A row is made only when it comes near, so the home opens at once and scrolls lightly.
const seen = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    near.push(target.dataset.key);
    if (near.length === 1) requestAnimationFrame(makeNext);
  }
}, { rootMargin: '700px 0px' });

function showHome() {
  seen.disconnect();
  classList.remove('nothing');
  pointed = { row: 0, card: 0 };
  byId('rows').scrollTop = 0;
  byId('rows').replaceChildren(...ROWS.map((row) => h('section', { 'data-key': row.key, className: 'empty-row' })));
  rowPlace('mizrahi').before(genres());
  let made = 0;
  for (const row of ROWS) {
    if (row.songs ? row.songs().length < (row.least ?? 4) : row.key === 'because' && !lastHeard()) {
      rowPlace(row.key).remove();
      continue;
    }
    rowPlace(row.key).append(h('h2', {}, titleOf(row)), h('ul'));
    if (made++ < 3) makeRow(row);
    else seen.observe(rowPlace(row.key));
  }
  point(0, 0, true);
  askForIdeas();
}
function makeRow(row) {
  if (row.songs) return fillRow(row, row.songs());
  const { at = 0, about = '', songs = [] } = kept[row.key] ?? {};
  const fits = songs.length > 0 && about === aboutOf(row);
  if (fits) fillRow(row, songs);
  else rowPlace(row.key)?.querySelector('ul').replaceChildren(...Array.from({ length: 8 }, () => h('li', { className: 'ghost' }, h('i'))));
  // An old row is still shown. The new one is there the next time.
  if (!fits || Date.now() - at > (row.hours ?? 24) * HOUR) askForRow(row);
}
function genres() {
  const place = h('section', { className: 'genres' }, h('h2', {}, t('לפי ז׳אנר')));
  const list = h('div', {});
  for (const row of ROWS.filter(({ genre }) => genre)) {
    const button = h('button', { type: 'button' }, titleOf(row));
    button.addEventListener('click', () => {
      const to = rowPlace(row.key);
      if (to) byId('rows').scrollTo({ top: to.offsetTop - 10, behavior: 'smooth' });
    });
    list.append(button);
  }
  place.append(list);
  return place;
}

function fillRow(row, songs) {
  if (row.ask) songs = wanted(songs);
  const place = rowPlace(row.key);
  if (!place) return;
  if (songs.length < (row.least ?? 4)) return place.remove();
  // What another row shows already is not shown again, as long as enough is left.
  const shown = new Set([...document.querySelectorAll('#rows .card')].map(({ dataset }) => dataset.id));
  const others = songs.filter(({ id }) => !shown.has(id));
  const list = (row.ask && others.length > 7 ? others : songs).slice(0, 20);
  const strip = h('ul', {}, ...list.map((song, i) => card(row, song, i)));
  const playAll = h('button', { type: 'button', className: 'all', title: t('לנגן את כל השורה'), 'aria-label': t('לנגן את כל השורה') });
  playAll.selahHtml = drawing('<path class="solid" d="M8 5v14l11-7z" />');
  playAll.addEventListener('click', () => {
    playList(list);
    goTo('now');
  });
  place.classList.remove('empty-row', 'failed');
  place.replaceChildren(h('h2', {}, titleOf(row), ...(row.key === 'continue' ? [] : [playAll])), strip, turner(strip, -1), turner(strip, 1));
  const update = () => {
    const far = Math.abs(strip.scrollLeft);
    place.classList.toggle('has-before', far > 4);
    place.classList.toggle('has-after', far < strip.scrollWidth - strip.clientWidth - 4);
  };
  strip.addEventListener('scroll', update, { passive: true });
  requestAnimationFrame(update);
  if (!hero) point(0, 0, true);
}
function turner(strip, way) {
  const button = h('button', { type: 'button', className: way > 0 ? 'turn after' : 'turn before', 'aria-label': t(way > 0 ? 'עוד שירים' : 'חזרה בשורה'), tabIndex: -1 });
  button.selahHtml = drawing('<path d="M14.500 6l-6 6 6 6" />');
  button.addEventListener('click', () => strip.scrollBy({ left: strip.clientWidth * 0.8 * way * (isEnglish ? 1 : -1), behavior: 'smooth' }));
  return button;
}
function card(row, song, i) {
  const image = h('img', { crossOrigin: 'anonymous', alt: '', draggable: false, decoding: 'async', loading: i < 8 ? 'eager' : 'lazy', src: `https://i.ytimg.com/vi/${song.id}/mqdefault.jpg` });
  const element = h('li', { className: 'card', 'data-id': song.id }, h('i', {}, image), songText(names(song)));
  if (row.key === 'continue') {
    element.classList.add('half');
    element.append(h('em', { style: `--done: ${(song.time / song.length) * 100}%` }));
    if (timeLeft(song)) element.append(h('small', {}, timeLeft(song)));
  }
  element.song = song;
  element.addEventListener('pointerenter', ({ clientX, clientY }) => {
    clearTimeout(pointTimer);
    if (!element.querySelector('.extras')) element.append(extras(song, ['next', 'add', 'keep'])); // only where they are needed
    // The arrows move the rows under a mouse that stands still. That is not pointing.
    if (`${clientX},${clientY}` === mouseAtKey) return;
    mouseAtKey = '';
    // Not every card on the way, and none while the rows run under the mouse
    const wait = () => {
      const rest = 150 - (performance.now() - movedAt);
      if (rest > 0) pointTimer = setTimeout(wait, rest);
      else if (element.isConnected) pointTo(element);
    };
    pointTimer = setTimeout(wait, 110);
  });
  element.addEventListener('pointerleave', () => clearTimeout(pointTimer));
  element.addEventListener('click', () => playFromHome(song));
  return element;
}
function playFromHome(song) {
  if (isResting() && song.id === current()?.id) toggle();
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
    if (down.button || down.target.closest('.leave, .play, .next')) return;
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

// The small window in the corner is closed: the song stops, and waits in the first row of the home.
function closeDock() {
  if (state.isPlaying) toggle();
  save({ time: state.time });
  classList.remove('leaving');
  classList.add('undocked');
  if (view === 'home' && byId('rows').scrollTop < 60) showHome();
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
const cardRows = () => [...document.querySelectorAll('#rows section')].map((row) => [...row.querySelectorAll('.card')]).filter(({ length }) => length);
function pointTo(element) {
  const rows = cardRows();
  const row = rows.findIndex((cards) => cards.includes(element));
  pointed = { row, card: rows[row].indexOf(element) };
  for (const one of document.querySelectorAll('#rows .card.at')) one.classList.remove('at');
  element.classList.add('at');
  showHero(element.song, element.closest('section').querySelector('h2').firstChild.textContent);
}
function point(row, at, isQuiet) {
  const rows = cardRows();
  byId('hero').hidden = !rows.length;
  if (!rows.length) return (hero = null);
  row = Math.max(0, Math.min(rows.length - 1, row));
  const element = rows[row][Math.max(0, Math.min(rows[row].length - 1, at))];
  pointTo(element);
  if (isQuiet) return;
  // The row comes up to the picture, and the song into sight.
  byId('rows').scrollTo({ top: row ? element.closest('section').offsetTop - 8 : 0, behavior: 'smooth' });
  const strip = element.parentElement;
  const [mine, all] = [element.getBoundingClientRect(), strip.getBoundingClientRect()];
  const room = 70; // so the next one is seen too
  const by = mine.left < all.left + room ? mine.left - all.left - room : mine.right > all.right - room ? mine.right - all.right + room : 0;
  strip.scrollBy({ left: by, behavior: 'smooth' });
}
function homeKey(key) {
  mouseAtKey = mouse;
  clearTimeout(pointTimer);
  const next = isEnglish ? 'ArrowRight' : 'ArrowLeft';
  if (key === 'Enter') hero && playFromHome(hero);
  else if (key === 'ArrowDown') point(pointed.row + 1, 0);
  else if (key === 'ArrowUp') point(pointed.row - 1, 0);
  else point(pointed.row, pointed.card + (key === next ? 1 : -1));
}

const timeLeft = ({ time, length }) => (time && length >= LONG ? t('נשארו {0} דק׳', Math.max(1, Math.round((length - time) / 60))) : '');
function showHero(song, label) {
  const { track, artist } = names(song);
  byId('hero-label').textContent = [label, timeLeft(song)].filter(Boolean).join(' · ');
  byId('hero-play').lastChild.textContent = t(song.time ? 'להמשיך' : 'נגן');
  if (hero?.id === song.id) return (hero = song);
  hero = song;
  byId('hero-title').textContent = track;
  byId('hero-artist').textContent = artist;
  byId('hero-extras').replaceChildren(extras(song, ['next', 'add', 'keep']));
  const text = byId('hero-text');
  text.classList.remove('swap');
  void text.offsetWidth;
  text.classList.add('swap');
  const image = cover(song.id);
  image.addEventListener('load', () => {
    if (hero?.id !== song.id || image.naturalWidth <= 120) return;
    for (const old of byId('hero-picture').querySelectorAll('.on')) {
      old.classList.remove('on');
      setTimeout(() => old.remove(), 700);
    }
    byId('hero-picture').append(image);
    void image.offsetWidth;
    image.classList.add('on');
    classList.add('pictured');
  });
}

;
// In the search: what kind of thing is looked for, and the pages of artists and albums.

const KINDS = [['all', 'הכול'], ['songs', 'שירים'], ['clips', 'קליפים'], ['live', 'הופעות'], ['albums', 'אלבומים'], ['artists', 'אמנים']];
let kind = 'all';
let who = null; // the artist whose name was typed
let kindButtons = [];
function startPages() {
  kindButtons = KINDS.map(([name]) => {
    const button = h('button', { type: 'button', 'data-kind': name });
    button.addEventListener('click', () => setKind(name));
    return button;
  });
  byId('kinds').append(...kindButtons);
  setKind('all', true);
  byId('who').addEventListener('click', () => who && openPage(who));
  byId('page').addEventListener('scroll', ({ target }) => target.style.setProperty('--gone', Math.min(1, target.scrollTop / (innerHeight * 0.45))), { passive: true });
}

function setKind(name, isQuiet) {
  const isNew = kind !== name;
  kind = name;
  for (const [i, button] of kindButtons.entries()) {
    button.textContent = t(KINDS[i][1]);
    button.setAttribute('aria-pressed', button.dataset.kind === kind);
  }
  if (!isNew || isQuiet) return;
  ask(true);
}
function showWho(artist) {
  who = artist ?? null;
  const button = byId('who');
  button.hidden = !who;
  button.classList.remove('at');
  if (!who) return;
  button.replaceChildren(face(who), h('div', {}, h('b', { dir: 'auto' }, who.name), h('span', {}, inLine(t('אמן'), aboutOfPage(who)))), arrow());
}

const FORMS = { single: 'סינגל', ep: 'EP', album: 'אלבום' };
const aboutOfPage = ({ audience, form, about }) => inLine(audience && t('{0} מאזינים בחודש', audience), form && t(FORMS[form]), about);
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
  pages.push({ ...item, key: keyOf(item) });
  byId('query').blur();
  if (view !== 'search') goTo('search', true);
  showPage();
}
function closePage() {
  pages.pop();
  if (pages.length) return showPage();
  showPage();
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
  const text = [aboutOfPage(about?.name ? about : open), open.page === 'album' && songs.length ? `${songCount(songs.length)} · ${t('{0} דק׳', Math.round(songs.reduce((sum, { length }) => sum + length, 0) / 60))}` : ''].filter(Boolean).join(' · ');
  const head = h('div', { className: 'head' },
    roundButton('חזרה', '<path d="M5 12h13.500M12.500 5.500 19 12l-6.500 6.500" />', closePage, 'leave'),
    ...(open.page === 'album' ? [face({ page: 'album', picture: about?.picture || picture })] : []),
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
  return h('ul', { className: `tracks${isNumbered ? ' numbered' : ''}` }, ...songs.slice(0, shown).map((song, i) => {
    const { track, artist } = names(song);
    const isPlaying = isStarted && song.id === current()?.id;
    const row = h('li', { 'data-id': song.id, className: isPlaying ? 'playing-now' : '' }, isNumbered ? h('em', {}, i + 1) : smallCover(song.id), songText({ track, artist }), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
    row.addEventListener('click', () => {
      if (isPlaying && current()?.id === song.id) return goTo('now');
      playList(songs, i);
      goTo('now');
    });
    return row;
  }));
}
// A song with a picture, an album or an artist
function tile(item) {
  const isSong = !item.page;
  const { track, artist } = isSong ? names(item) : { track: item.name, artist: aboutOfPage(item) };
  const element = h('li', { className: `tile ${item.page ?? 'clip'}`, 'data-id': item.id }, isSong ? h('i', { className: 'face' }, smallCover(item.id)) : face(item), h('div', {}, h('b', { dir: 'auto' }, track), h('span', {}, isSong ? `${artist} · ${clock(item.length)}` : artist)));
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
    for (const key of [...votes.keys()].sort((a, b) => sum(b) - sum(a))) {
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
    const [before, after] = [times[low - 1] ?? -Infinity, times[low] ?? Infinity];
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
        let [found, all] = [0, 0];
        for (const { word, time } of words) {
          const weight = Math.min(4, word.length);
          all += weight;
          if (Math.abs(nearest(places.get(word) ?? [], time + shift) - time - shift) < NEAR) found += weight;
        }
        return all ? found / all : 0;
      }),
    );
    // The best way through the song. It is dear to change the shift, and time never goes back:
    // where a clip leaves out a verse, the lines of that verse are left out too.
    const scores = [heard[0]];
    const from = [shifts.map(() => null)];
    for (let i = 1; i < rows.length; i++) {
      from.push([]);
      scores.push(shifts.map((shift, k) => {
        let [best, value] = [[i - 1, k], scores[i - 1][k]];
        shifts.forEach((other, j) => {
          if (j === k) return;
          let last = i - 1;
          while (last > 0 && i - last < 40 && rows[last].time + other > rows[i].time + shift - 0.3) last--;
          if (rows[last].time + other > rows[i].time + shift - 0.3) return;
          if (scores[last][j] - CHANGE > value) [best, value] = [[last, j], scores[last][j] - CHANGE];
        });
        from[i].push(best);
        return value + heard[i][k];
      }));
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
// Is everything working? Three lights in the settings, and a dot on their button when
// something is wrong. Green is shown only for what was really checked.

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
  showNumbers();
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
  for (const [name, status] of Object.entries(all)) {
    const tile = byId(`status-${name}`);
    tile.dataset.level = status.level;
    // The color says it. The words are there for the mouse and for screen readers.
    const details = [t(status.text), status.note].filter(Boolean).join(', ');
    tile.title = details;
    tile.setAttribute('aria-description', details);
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

// The numbers run up to their value when the settings open.
let numbersFrame;
function showNumbers(from = 1) {
  cancelAnimationFrame(numbersFrame);
  const { songs, seconds } = saved.stats;
  const startedAt = performance.now();
  const isStill = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const draw = (now) => {
    const part = isStill ? 1 : Math.min(1, from + (1 - from) * (1 - (1 - Math.min(1, (now - startedAt) / 900)) ** 3));
    byId('count-songs').textContent = Math.round(songs * part).toLocaleString('en');
    byId('count-time').textContent = clock(seconds * part);
    if (part < 1) numbersFrame = requestAnimationFrame(draw);
  };
  draw(startedAt);
}

function openStatus() {
  if (Date.now() - ads.at > 10 * MINUTE || ads.result !== 'works') check();
  ping();
  showStatus();
  showNumbers(0);
}

function startStatus() {
  byId('status-ads').addEventListener('click', check);
  byId('status-link').addEventListener('click', ping);
  byId('status-card').addEventListener('click', () => setPanel('sound'));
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
  { name: 'dock', drawing: 'drag', text: 'את החלון הקטן אפשר לגרור לכל מקום', when: () => view !== 'now' && isStarted && state.isPlaying && !classList.contains('undocked') },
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
  quality: 1080, subs: false, subsPlace: null, subsSize: 1, dockPlace: null, breathe: true, skipping: true, offers: true, stats: { songs: 0, seconds: 0 },
  heard: {}, // how many times each song was heard
  ideas: { at: 0, key: '', songs: [] }, moves: {}, places: [], tips: [], // moves: how much to move the words of a song, in seconds
  ...JSON.parse(localStorage.getItem('room') ?? '{}'),
};
const save = (changes) => {
  Object.assign(saved, changes);
  localStorage.setItem('room', JSON.stringify(saved));
};

let { queue, index } = saved;
let state = { time: 0, length: 0, isPlaying: false, isReady: false };
let isAway = false; // nobody sees the window, so nothing has to move in it
let isStarted = false; // false until the last song from the previous time is played again
const current = () => queue[index];

// "Artist - Song (Official Video)" is a file name. This is what people call the song.
function names({ title, author }) {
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
  const live = isAway ? '' : isOpen('sound') ? 'bars' : saved.breathe ? 'bass' : '';
  order('sound', { bands: SOUNDS[saved.preset].bands, night: saved.preset === 'night', live });
}

const hears = {
  hello({ id }) {
    canHear = true;
    order('quality', { to: saved.quality });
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
    state = next;
    showState();
  },
  light: ({ pixels }) => takeLight(pixels),
  ended: ({ id }) => {
    if (id !== current()?.id) return;
    save({ places: saved.places.filter((place) => place.id !== id) });
    step(1);
  },
  next: () => step(1),
  previous: () => step(-1),
  failed({ id }) {
    if (id !== current()?.id) return;
    toast(t('השיר הזה לא זמין, עוברים לבא'));
    step(1);
  },
  results: showResults,
  heard,
  words: takeWords,
  checked: showChecked,
  watched: (video) => setTimeout(() => watched?.(video), 300),
  ad: adPassed,
  pong,
  mix: addMix,
  row: takeRow,
  page: takePage,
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
  step(1);
}, 1000);

// --- Songs ---

const slim = ({ id, title, author, length }) => ({ id, title, author, length });

function playAt(at, from) {
  if (!queue[at]) return;
  const place = from ?? placeOf(queue[at].id);
  if (!from && place) toast(t('ממשיכים מ־{0}', clock(place)), t('מההתחלה'), () => seek(0));
  from = place;
  index = at;
  queue[at] = slim(queue[at]); // it was wanted, and here it is
  isStarted = true;
  classList.remove('undocked');
  isCounted = isHeard = false;
  startedAt = Date.now();
  attempts = 0;
  const song = current();
  state = { time: from, length: song.length, isPlaying: true, isReady: false };
  order('play', { id: song.id, at: from });
  save({ queue, index, time: from, recent: [{ ...slim(song), at: Date.now() }, ...saved.recent.filter(({ id }) => id !== song.id)].slice(0, 60) });
  showSong();
}
function step(by) {
  if (by < 0 && (state.time > 4 || index === 0)) return seek(0);
  playAt(index + by);
}
function toggle() {
  if (!current()) return;
  if (!isStarted) return playAt(index, saved.time > 10 ? saved.time : 0);
  order('toggle');
  state.isPlaying = !state.isPlaying;
  if (state.isPlaying) classList.remove('undocked');
  showState();
}
function seek(to) {
  if (!isStarted) return;
  state.time = to;
  order('seek', { to });
  showState();
}
// The songs that go well with this one, so the music never stops. Asked for once a song
// plays, because the first one opens a new page and anything asked before that is lost.
let mixAskedAt = 0;
function askForMix() {
  if (index < queue.length - 3 || Date.now() - mixAskedAt < 6000) return;
  mixAskedAt = Date.now();
  order('mix', { id: queue.at(-1).id });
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
const setBars = (element, bars) => element.style.setProperty('--bars', `${(bars && bars * 100 + 0.7).toFixed(1)}%`); // a little more, for the soft edge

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
      image.addEventListener('load', () => image.naturalWidth > 120 && setBars(cut, barsOf(image)));
      screen.addEventListener('click', () => {
        const at = queue.findIndex(({ id }) => id === song.id);
        if (at === index) clickScreen();
        else playAt(at);
      });
      screen.dataset.pos = pos < 0 ? -2 : 2; // comes in from the side
      byId('wall').append(screen);
      screen.getBoundingClientRect();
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
  byId('upnext').firstChild.textContent = mine ? t('השיר הבא · {0} בתור', mine) : t('השיר הבא');
  byId('upnext').lastChild.textContent = names(next).track;
}

function showSong() {
  const song = current();
  classList.toggle('empty', !song);
  if (!song) return;
  const { track, artist } = names(song);
  for (const [id, text] of [['title', track], ['artist', artist], ['small-title', track], ['small-artist', artist], ['dock-title', track], ['dock-artist', artist]]) {
    const element = byId(id);
    element.textContent = text;
    element.classList.remove('swap');
    void element.offsetWidth;
    element.classList.add('swap');
  }
  document.title = `${track} · ${artist}`;
  fitTitle();
  byId('stage').classList.remove('live');
  showScreens();
  showNext();
  showLike();
  showState();
  if (view === 'library' && shownList === QUEUE && !dragged) showLibrary(true);
  if (view === 'search') showPicked();
  findLyrics(song);
  findSegments(song);
  findSubs();
}

// A long name gets smaller letters, down to half. Only then is it cut.
function fitTitle() {
  const title = byId('title');
  title.style.setProperty('--fit', 1);
  title.style.setProperty('--fit', Math.max(0.5, Math.min(1, (title.clientWidth / title.scrollWidth) * 0.99)));
}
window.addEventListener('resize', fitTitle);
byId('names').addEventListener('transitionend', ({ target }) => target.id === 'names' && fitTitle()); // the panel took some of its room
document.fonts.addEventListener('loadingdone', fitTitle);

let lastSaved = 0;
function showState() {
  const { time, isPlaying, isReady, isLost } = state;
  const length = state.length || current()?.length || 0;
  classList.toggle('playing', isPlaying);
  classList.toggle('waiting', isStarted && isPlaying && !isReady);
  classList.toggle('started', isStarted);
  if (isReady && isStarted) {
    byId('stage').classList.add('live');
    screens.get(current().id)?.classList.add('live');
    setBars(byId('stage'), state.bars ?? 0);
    setBars(byId('floor'), state.bars ?? 0);
    setBars(byId('offers'), state.bars ?? 0);
    setBars(byId('subs'), state.bars ?? 0);
    askForMix();
    if (!isCounted) {
      isCounted = true;
      songStarted();
    }
  }
  byId('passed').textContent = clock(time);
  byId('total').textContent = clock(length);
  const bar = byId('seek');
  if (!bar.matches(':active')) {
    bar.max = Math.max(1, Math.round(length));
    bar.value = time;
    bar.style.setProperty('--fill', `${length ? (time / length) * 100 : 0}%`);
  }
  if (!isHeard && isReady && isPlaying && time > 30) {
    isHeard = true;
    countHeard();
  }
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
}
const frame = new OffscreenCanvas(32, 18).getContext('2d');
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
  root.style.setProperty('--hue', hue.toFixed(0));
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
  hue += ((((target - hue) % 360) + 540) % 360) - 180; // the short way around the color wheel
  root.style.setProperty('--hue', hue.toFixed(0));
}
setInterval(shine, 70);

// --- Lyrics ---

let lines = [];
let active = -1;

// The words with times were timed by the album, and a clip begins later or stops in the
// middle. So first what is heard in this video is asked for, and they are moved to it (see
// ../src/fitting.js). Without them: captions made by people, or plain words, which get their
// times from what a machine heard, or from the same words elsewhere.
async function findLyrics(song) {
  lines = [];
  active = -1;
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
      const fit = fitTimes(timed, sung);
      if (fit.share > best.share + (sung === exact ? 0.15 : 0)) best = fit; // the machine knows the moment of every word
    }
  }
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
  if (sing && panel) setPanel('');
  if (sing && words === 'none' && current()) toast(t('לא מצאתי מילים לשיר הזה'));
  showAside();
  document.querySelector('[data-do=sing]').setAttribute('aria-pressed', sing);
}

// --- Parts that are not music ---

const PARTS = { sponsor: 'חסות', selfpromo: 'קידום עצמי', interaction: 'בקשת לייק', intro: 'פתיח', outro: 'סיום', music_offtopic: 'קטע בלי מוזיקה' };
let segments = [];

async function findSegments({ id }) {
  segments = [];
  const found = await bridge.segments(id);
  if (id === current()?.id) segments = found ?? [];
}
function skip() {
  if (!saved.skipping || !state.isPlaying || !state.isReady) return;
  const part = segments.find(({ start, end, isDone }) => !isDone && state.time >= start && state.time < end - 0.5);
  if (!part) return;
  part.isDone = true; // going back into it means it is wanted
  const seconds = part.end - state.time;
  addSkipped(seconds);
  if (part.end > state.length - 1.5) return step(1);
  seek(part.end);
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
  const spots = [...document.querySelectorAll('#results, #songs, #rows, #rows ul, #page, #page ul')]
    .filter(({ scrollTop, scrollLeft }) => scrollTop || scrollLeft)
    .map((list) => [list, list.scrollTop, list.scrollLeft]);
  origin = { view, spots };
  showReturn();
}
function showReturn() {
  const playlist = origin.view === 'library' && playlistOf(shownList);
  const name = playlist ? nameOf(playlist) : t({ home: 'בית', library: 'הספרייה', search: 'חיפוש' }[origin.view]);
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
  for (const id of ['home', 'now', 'search', 'library']) byId(id).inert = id !== next;
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === next) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  classList.toggle('away', next !== 'now');
  classList.toggle('at-home', next === 'home');
  root.classList.toggle('steady', next === 'home');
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
  if (next === 'library') showLibrary();
  if (next === 'home' && !asItWas) showHome();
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
  const request = { text, kind };
  if (isSameText === true) byId('results').classList.add('waiting');
  askTimer = setTimeout(() => {
    asked = text;
    answered = false;
    order('search', request);
    // Once more if nothing came back at all.
    askTimer = setTimeout(() => asked === text && request.kind === kind && !answered && order('search', request), 5000);
  }, isSameText === true ? 0 : 260);
}
function showRecent() {
  setKind('all', true);
  showWho();
  showIdeas();
  askForIdeas();
}
function showResults({ text, songs, purpose, kind: askedKind = 'all', artist }) {
  if (purpose === 'ideas') return takeIdeas(songs);
  if (text !== asked || askedKind !== kind || (answered && (!songs || found.length))) return; // a late good answer still counts
  if (!songs && !answered) askTimer = setTimeout(() => order('search', { text, kind }), 1500);
  answered = true;
  showWho(artist);
  showFound(songs ?? [], songs ? t('לא מצאתי כלום על ״{0}״', text) : t('אין חיבור ל־YouTube. בדוק את האינטרנט ונסה שוב'));
  if (playWhenFound && found.length) choose(0);
}
function showFound(songs, hint) {
  found = songs;
  picked = 0;
  byId('results').className = songs[0]?.page ? 'to-pages' : '';
  byId('results').scrollTop = 0;
  byId('results').replaceChildren(
    ...found.map((song, i) => {
      const row = song.page ? pageRow(song) : h('li', { role: 'option' }, cover(song.id), songText(names(song)), extras(song, ['next', 'add', 'keep']), h('span', {}, clock(song.length)));
      row.addEventListener('click', () => choose(i));
      return row;
    }),
    ...(found.length ? [] : [h('li', { id: 'hint' }, hint)])
  );
  pick(0);
}
function pick(i) {
  picked = Math.max(0, Math.min(found.length - 1, i));
  showPicked();
  byId('results').children[picked]?.scrollIntoView({ block: 'nearest' });
}
// The one that Enter plays carries the button. The song that plays now shows that it does.
function showPicked() {
  if (isIdeas()) return;
  [...byId('results').children].forEach((row, at) => {
    if (row.id === 'hint') return;
    const isPicked = at === picked;
    const isPlaying = isStarted && found[at].id === current()?.id;
    row.setAttribute('aria-selected', isPicked);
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
function showLibrary(isSamePlace) {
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
  document.querySelector('#mine ul').scrollTop = listsPlace;
  readAccount();
  if (playlist && !isOwn(playlist) && Date.now() - playlist.at > STALE) updatePlaylist(playlist);
  const { songs, hint } = playlist
    ? { songs: playlist.songs ?? [], hint: t(isOwn(playlist) ? 'עוד אין כאן שירים. הסימן של הפלייליסט ליד כל שיר מוסיף אותו לכאן' : playlist.songs ? 'אין בפלייליסט הזה שירים שאפשר לנגן' : 'מביא את השירים…') }
    : all[shownList];
  const isQueue = shownList === QUEUE;
  const rows = songs.map((song, i) => {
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
  });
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
  if (isAtRow) [...document.querySelectorAll('#songs [data-kind=unlike]')].at(Math.min(place, saved.liked.length - 1))?.focus({ focusVisible: true });
  toast(t('{0} הוסר מ״אהבתי״', names(song).track), t('ביטול'), () => {
    const others = saved.liked.filter(({ id }) => id !== song.id);
    show([...others.slice(0, place), song, ...others.slice(place)]);
  }, 8000);
}

// --- Sound ---

let panel = ''; // 'sound', 'settings' or closed
let panelPath = []; // where its back button leads: another panel, or the place it was opened from
function setPanel(name) {
  if (name === panel) return;
  if (!name) panelPath = [];
  else if (view !== 'now') {
    goTo('now');
    panelPath = ['place'];
  } else if (panel) panelPath = panelPath.includes(name) ? panelPath.slice(0, panelPath.indexOf(name)) : [...panelPath, panel];
  panel = name;
  if (name) {
    byId('panel-title').textContent = t({ sound: 'צליל', settings: 'הגדרות' }[name]);
    byId('sound').hidden = name !== 'sound';
    byId('settings').hidden = name !== 'settings';
    byId('panel').scrollTop = 0;
    setDevicesOpen(false);
  }
  if (name) showSettings();
  if (name === 'settings') openStatus();
  if (name) {
    // The parts come in one after the other.
    byId(name).classList.remove('enter');
    void byId(name).offsetWidth;
    byId(name).classList.add('enter');
  }
  for (const button of document.querySelectorAll('[data-do=sound], [data-do=settings]')) button.setAttribute('aria-expanded', button.dataset.do === name);
  byId('panel').inert = !name;
  showAside();
  fitTitle();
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
bridge.onOrder((order) => {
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
function showSettings() {
  byId('panel-title').title = t('גרסה {0}', version);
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
  byId('heard-count').textContent = saved.recent.length;
}
function setLanguage(language) {
  save({ language });
  useLanguage(language);
  if (panel) byId('panel-title').textContent = t({ sound: 'צליל', settings: 'הגדרות' }[panel]);
  showPresets();
  showDevices();
  setDevicesOpen(false);
  showSettings();
  showAbout(words);
  if (words === 'looking') showLines('none', [t('מחפש את המילים…')]);
  setKind(kind, true);
  if (view === 'library') showLibrary();
  if (view === 'search' && isIdeas()) showIdeas();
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
  order('light', { isWanted: !wantsBig });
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
  next: () => step(1),
  back: () => step(-1),
  like,
  keep: () => openKeeper(current()),
  dislike: () => current() && dislike(),
  sing: () => setSing(!saved.sing),
  subs: () => setSubs(!saved.subs),
  sound: () => (isOpen('sound') ? leavePanel() : setPanel('sound')),
  settings: () => (isOpen('settings') ? leavePanel() : setPanel('settings')),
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
  if (!panel || target.closest('#panel, #sheet, #toast, #tip, #tour, #lost, .win, input, [data-do=sound]')) return;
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
  if (button) goTo(button.dataset.view);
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
  if (!isStarted || !state.length) return;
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
  const now = performance.now();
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
canMoveDock();
setSubs(saved.subs);
setVolume(saved.volume, true);
byId('panel').inert = true;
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
  toast(t('יש גרסה חדשה'), t('להפעיל עכשיו'), () => {
    if (isStarted) save({ time: state.time });
    bridge.restart();
  }, 20_000);
});
bridge.alive();

;
// The remote. Everything the mouse does on the computer, with four arrows, OK and Back.
// The pointer of the Magic Remote is a mouse, and works as there.

const BACK = 461;
const MEDIA = { 415: 'play', 19: 'pause', 10252: 'toggle', 413: 'stop', 417: 'forward', 412: 'rewind', 425: 'next', 424: 'previous', 33: 'next', 34: 'previous' };
const COLORS = { 403: 'like', 404: 'sing', 405: 'subs', 406: 'big' };
const typing = () => document.activeElement === byId('query') || document.activeElement?.matches?.('#mine input, #sheet input');
const focused = () => (document.activeElement && document.activeElement !== document.body && document.activeElement.closest('#app') ? document.activeElement : null);

const isSeen = (element) => {
  if (element.disabled || element.closest('[inert], [hidden]')) return false;
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== 'hidden';
};
const STOPS = 'button, input[type="checkbox"], #mine input, #songs li[data-id], #page li[data-id], #sheet input';
function stops() {
  const places = isSheetOpen() ? ['#sheet'] : panel ? ['#panel'] : ['#toast', '#lost', 'nav', 'header > .win:last-of-type', '#return', '#dock', `#${view}`];
  return places.flatMap((place) => [...document.querySelectorAll(place)]).flatMap((place) => [...(place.matches('button') ? [place] : []), ...place.querySelectorAll(STOPS)]).filter(isSeen);
}
function focusOn(element) {
  if (!element) return false;
  if (element.tabIndex < 0) element.tabIndex = -1;
  element.focus({ preventScroll: true, focusVisible: true });
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}

// The nearest one on that side. What stands straight ahead comes before what is off to the side.
function nearest(from, way) {
  const isAcross = way === 'left' || way === 'right';
  let best = null;
  let least = Infinity;
  for (const element of stops()) {
    if (element === document.activeElement) continue;
    const to = element.getBoundingClientRect();
    const ahead = { left: from.left - to.right, right: to.left - from.right, up: from.top - to.bottom, down: to.top - from.bottom }[way];
    if (ahead < -8) continue;
    const aside = isAcross ? Math.max(0, to.top - from.bottom, from.top - to.bottom) : Math.max(0, to.left - from.right, from.left - to.right);
    const off = isAcross ? Math.abs(to.top + to.height / 2 - from.top - from.height / 2) : Math.abs(to.left + to.width / 2 - from.left - from.width / 2);
    const far = Math.max(0, ahead) + aside * 3 + off * 0.25;
    if (far < least) [best, least] = [element, far];
  }
  return best;
}
function move(way) {
  const at = focused();
  if (!at) return focusOn(panel || isSheetOpen() ? stops()[0] : null);
  // In a list the neighbour is known, however long it is.
  const row = at.closest('#songs li[data-id], .tracks li[data-id]');
  if (row && (way === 'up' || way === 'down')) {
    const next = way === 'up' ? row.previousElementSibling : row.nextElementSibling;
    if (next?.matches('li[data-id]')) return focusOn(next);
  }
  if (row === at && way === endSide()) return focusOn(row.querySelector('.extras button'));
  if (row && at !== row && way !== endSide() && !at.previousElementSibling) return focusOn(row);
  return focusOn(nearest(at.getBoundingClientRect(), way));
}
const endSide = () => (isEnglish ? 'right' : 'left');
// A question that is on the screen comes before the tabs.
const toTabs = () => focusOn([...document.querySelectorAll('#toast button')].find(isSeen) ?? document.querySelector(`nav [data-view="${view}"]`));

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
    if (key === 'ArrowUp' && pointed.row === 0) toTabs();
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
    if (key === 'Enter') return found.length && choose(picked);
    if (way === 'up' && picked < step) return isIdeas() ? byId('query').focus() : focusOn(who ? byId('who') : document.querySelector('#kinds [aria-pressed=true]'));
    if (isIdeas()) pickIdea(picked + (isAcross ? (way === endSide() ? 1 : -1) : way === 'down' ? step : -step));
    else if (isAcross) way === endSide() && focusOn(byId('results').children[picked]?.querySelector('.extras button'));
    else pick(picked + (way === 'down' ? 1 : -1));
  },
  library: () => focusOn(document.querySelector('#songs li[data-id]') ?? document.querySelector('#lists button')),
};

function press(event) {
  const { keyCode } = event;
  const key = event.key === 'Enter' || keyCode === 13 ? 'Enter' : ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'][keyCode - 37] ?? event.key;
  const way = arrows[key];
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
  if (key === 'Enter' && at) return at.click();
  if (way && isSheetOpen()) return move(way);
  if (way && (at || panel)) {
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
    if (view === 'now' && !panel && at.closest('.controls') && way === 'up') return focusOn(document.querySelector('.feel button'));
    if (view === 'now' && !panel && at.closest('.feel') && way === 'up') return toTabs();
    if (view === 'now' && !panel && at.closest('.feel') && way === 'down') return focusOn(document.querySelector('#deck .play'));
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
  if (what === 'toggle' || state.isPlaying === (what !== 'play')) toggle();
}

// One place back each time. From the home, a second time closes the app.
let askedToLeave = 0;
function goOut() {
  if (isSheetOpen()) return closeSheet();
  if (typing()) return document.activeElement.blur();
  if (panel) return leavePanel();
  if (isBig()) return setBig(false);
  if (view === 'now') {
    goBack();
    return document.activeElement?.blur();
  }
  if (view === 'search' && pages.length) {
    closePage();
    return document.activeElement?.blur();
  }
  if (view !== 'home') return goTo('home');
  if (Date.now() - askedToLeave < 4000) return bridge.window('close');
  askedToLeave = Date.now();
  toast(t('עוד לחיצה אחת לסגירה'));
}

// Nothing of the remote reaches the hidden page of YouTube.
for (const type of ['keydown', 'keyup', 'keypress']) {
  window.addEventListener(type, (event) => {
    event.stopImmediatePropagation();
    if (type === 'keydown' && press(event) !== false) event.preventDefault();
  }, true);
}
window.addEventListener('popstate', (event) => event.stopImmediatePropagation(), true);

document.dispatchEvent(new Event('selah-room'));

}
document.body ? openRoom() : document.addEventListener('DOMContentLoaded', openRoom);
})
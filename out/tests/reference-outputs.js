export default {
  stage: {
    url: 'http://127.0.0.1:8080/',
    width: 2560,
    height: 1440,
    fps: 60,
  },

  audio: {
    source: 'mix',
    sampleRate: 48000,
    channels: 2,
  },

  relay: {
    rtsp: 8554,
    rtmp: 1935,
    hls: 8888,
    webrtc: 8889,
    webrtcUdp: 8189,
    api: 9997,
  },

  profiles: {
    main: {
      codec: 'h264',
      width: 2560,
      height: 1440,
      fps: 60,
      bitrate: '20M',
      bufsize: '20M',
      keyframeS: 2,
      preset: 'p5',
      bframes: 0,
      audioBitrate: '160k',
    },
    twitch1080: {
      from: 'main',
      codec: 'h264',
      width: 1920,
      height: 1080,
      fps: 60,
      bitrate: '6M',
      bufsize: '6M',
      keyframeS: 2,
      preset: 'p5',
      bframes: 0,
      audioBitrate: '160k',
    },
  },

  destinations: {
    youtube: {
      enabled: false,
      profile: 'main',
      url: 'rtmps://a.rtmps.youtube.com:443/live2',
      key: 'youtube',
    },
    twitch: {
      enabled: false,
      profile: 'twitch1080',
      url: 'rtmp://live.twitch.tv/app',
      key: 'twitch',
    },
  },
};

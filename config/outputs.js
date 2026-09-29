import { local } from './settings.js';

export default local('outputs', {
  stage: {
    url: 'http://127.0.0.1:8080/',
    width: 1920,
    height: 1080,
    fps: 30,
  },

  stageVertical: {
    url: 'http://127.0.0.1:8080/?page=vertical',
    width: 1080,
    height: 1920,
    fps: 30,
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
      width: 1920,
      height: 1080,
      fps: 30,
      bitrate: '3.5M',
      bufsize: '3.5M',
      keyframeS: 2,
      preset: 'p4',
      bframes: 0,
      audioBitrate: '160k',
    },
    vertical: {
      source: 'vertical',
      codec: 'h264',
      width: 1080,
      height: 1920,
      fps: 30,
      bitrate: '3M',
      bufsize: '3M',
      keyframeS: 2,
      preset: 'p4',
      bframes: 0,
      audioBitrate: '160k',
    },
    twitch1080: {
      from: 'main',
      codec: 'h264',
      width: 1920,
      height: 1080,
      fps: 30,
      bitrate: '4.5M',
      bufsize: '4.5M',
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
    'youtube-vertical': {
      enabled: false,
      profile: 'vertical',
      url: 'rtmps://a.rtmps.youtube.com:443/live2',
      key: 'youtube-vertical',
    },
    twitch: {
      enabled: false,
      profile: 'main',
      url: 'rtmp://live.twitch.tv/app',
      key: 'twitch',
      dualFormat: 'vertical',
    },
    kick: {
      enabled: false,
      profile: 'main',
      url: 'rtmps://fa723fc1b171.global-contribute.live-video.net:443/app',
      key: 'kick',
    },
  },
});

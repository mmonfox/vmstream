import { local } from './settings.js';

export default local('chat', {
  youtube: { videoId: '', channel: '' },
  twitch: { enabled: false, channel: '', clientId: '', greenheat: false },
  kick: { channel: '', chatroomId: null },
});

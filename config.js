// Optional split-hosting override.
//
// Leave empty (default) to connect to the WebSocket relay on the same
// origin serving this page. When the static client and the relay are hosted
// separately, set this to the relay address, e.g.
//   window.DRIFT_RELAY_URL = "wss://drift-relay.example.com/ws";
window.DRIFT_RELAY_URL = "";

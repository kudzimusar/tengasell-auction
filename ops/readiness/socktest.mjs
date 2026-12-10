import { io } from "socket.io-client";
const url = process.argv[2];
const s = io(url, { auth: {}, transports: ["websocket", "polling"], timeout: 6000 });
s.on("connect", () => { console.log("CONNECTED", url); process.exit(0); });
s.on("connect_error", (e) => { console.log("CONNECT_ERROR", url, String(e)); process.exit(1); });
setTimeout(() => { console.log("TIMEOUT", url); process.exit(2); }, 7000);

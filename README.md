# YT Streamer
Pulls a YouTube video/live (yt-dlp) or a direct .mp4 link (looped seamlessly) and restreams it to any RTMP endpoint (ffmpeg, stream-copy) from the server, so it keeps running when you close the browser.

## Deploy on Render
1. Push this folder to a GitHub repo.
2. Render → New → Blueprint (uses render.yaml) or New → Web Service → Docker, plan Free.
3. Set ADMIN_PASSWORD (login: any username + that password).
4. Open the URL, enter the YouTube URL + RTMP URL/key, click Start.

## Keep it running 24/7 on the free tier
- Free services sleep after 15 min with no inbound traffic. The app self-pings every 10 min; also add a free
  UptimeRobot/cron-job.org monitor hitting https://YOUR-APP.onrender.com/health every 5 min as backup.
- Render restarts free instances occasionally and the disk is ephemeral. Set AUTO_START=true plus SOURCE_URL and RTMP_URL
  env vars so the stream resumes automatically after a restart.
- Free tier = 512 MB RAM / 0.1 CPU: only stream-copy works (no re-encoding, no scaling).

## Troubleshooting
- "Sign in to confirm you're not a bot": YouTube blocks many datacenter IPs. Export cookies.txt (Netscape format)
  from a logged-in browser and paste into a COOKIES_TXT env var.
- Destination rejects stream: it needs H.264 + AAC; change YTDLP_FORMAT if needed.

# Dumper 💦
**A free, ephemeral file-sharing service built entirely on Cloudflare's free tier**  
*(Pronounced "Cum Dump" - because why not)*  

<img width="682" alt="image" src="https://github.com/user-attachments/assets/5d15bd6a-12a0-4c2f-bae7-b5eb34973e74" />


## How It's Made 🛠️
**Cloudflare Stack:**
- 🧑💻 **Workers** - Handle 100k reqs/day free
- 📦 **R2 Storage** - 10GB free storage (no egress fees!)
- 🖼️ **Pages** - Hosts our fabulous landing page
- 🔄 **DNS** - Magic routing sauce

## Upload anything faster than you can say "curl"
```bash
curl -T your_file.txt https://dump.bihari.xyz
```
Up to 100 MB per file, 20 uploads a minute.
## Download before it's gone
The upload prints your link. The random part stops same-named files from clashing or being guessed.
```bash
wget https://dump.bihari.xyz/files/3f9c1e7b2a4d/your_file.txt
```
# Why This Rocks 🤘
- CLI Mogging
- Single curl command
- Zero config
- Auto-nuked after 24h
- Literally free

## Developing the frontend
```bash
npm install
npm run dev      # local preview
npm test         # build + check worker.js on a local runtime
npm run deploy   # build + wrangler deploy
```

## Kill switch
Stops uploads right away, downloads keep working. It asks for a value, anything works:
```bash
npx wrangler secret put UPLOADS_OFF
```
Back to normal:
```bash
npx wrangler secret delete UPLOADS_OFF
```

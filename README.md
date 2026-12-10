# World Quiz Live

One shared question for everyone, 30 seconds to answer, then a 10-second reveal with the answer and the top 10 countries.

## Run
    node server.js        # Node 18+, no dependencies
    open http://localhost:3000

## How countries are detected
The server reads the visitor's country from the host's header (`cf-ipcountry` on Cloudflare, `x-vercel-ip-country` on Vercel, etc.). Put the app behind one of those and it works worldwide. Without one, it falls back to the browser language region (e.g. en-ZA gives ZA), which is only a guess.

## Add questions
Edit `questions.json`: `{"category","q","a":["accepted answer", ...]}`. Matching ignores case, accents and punctuation, and allows small typos on longer answers.

## Scaling notes
This runs on one server and keeps state in memory. That is fine for thousands of players. For a true global audience, run one game-clock service, use Redis for answers, and fan results out through a CDN or WebSocket layer.

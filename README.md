# Chat Puppets

A Twitch TTS bot where viewers become characters on your stream. Chat types `!player1` to join, you pick someone at random, and everything they type is read aloud by a puppet that lip-syncs along.

Inspired by DougDoug's [ChatGodApp](https://github.com/DougDougGithub/ChatGodApp), written from scratch to be easier to set up. There's no Twitch login, no Python, no OBS plugin and nothing to `npm install`.

## Set up

1. Double-click **start.bat**. If Node.js is missing, it offers to install it. The dashboard opens in your browser.
2. Type your Twitch channel name and click **Connect**.
3. Add voices (optional, free computer voices work straight away):
   - **ElevenLabs:** paste an API key. Your cloned and saved voices appear in every voice menu.
   - **Speaker.bot:** open *Settings > WebSocket Server*, click *Start Server*, and turn on *Auto Start*. Then type your voice alias names into the dashboard.
4. In OBS, add a **Browser** source with `http://127.0.0.1:4747/overlay`, 1920 x 1080.

On a Mac or Linux, install Node.js 22+ and run `node server.js`.

## Use it on stream

- Tell chat to type `!player1`, `!player2` or `!player3`. Click **Pick at random** under a player, or **Pick everyone**.
- Only the picked viewers are read aloud. Swap them whenever you like.
- Viewers can start a message with a style: `(whisper) i know what you did`

  angry, cheerful, crying, excited, hopeful, laughing, sad, sarcastic, shouting, singing, terrified, unfriendly, whispering, random

- **Skip** cuts off the current message. **Clear queue** stops everything.
- **Customize** under each player changes the keyword, color and image. Any PNG or GIF works, and it bounces with the voice.
- You can have 1 to 6 players.

To practise offline, use **Try it without going live** on the dashboard.

## Which voices do styles work with?

| Voice | Styles |
| --- | --- |
| ElevenLabs v3 and v4 | Acted out |
| ElevenLabs Flash and Multilingual | Hinted at by changing speed and expressiveness |
| Free computer voices | Pitch and speed only |
| Speaker.bot | Not supported |

## Good to know

- **Credits:** ElevenLabs charges per character. Messages are cut at 200 characters by default (Settings > Chat rules). Skipped messages may still have used credits, because the next one in line is prepared early.
- **Moderation:** messages your mods delete leave the queue, and timed-out viewers are removed. Add your own blocked words in Settings.
- **Sound:** voices play through the dashboard tab, so keep it open. OBS records it as desktop audio. You can switch to playing through the overlay instead.
- **Your API key** is saved in `data/config.json` on this computer and is only sent to ElevenLabs. The dashboard never shows it. Don't share the `data` folder.
- **Speaker.bot** doesn't say when it has finished talking, so the puppet's mouth is timed by message length.

## For developers

`npm test` runs the tests. Set `PORT` to use a port other than 4747.

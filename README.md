# Cheer TTS

Text to speech for Twitch cheers, in the style of DougDoug's streams. When someone cheers 300 bits, their message appears on stream and is read out loud, with your own picture bobbing along to the voice.

It uses the voices built into Windows, so it works straight away. Add ElevenLabs or Speaker.bot for custom voices. There's no Twitch login, no OBS plugin and nothing to install.

## Set up

1. On this page, click **Code > Download ZIP** and unzip it somewhere you'll keep it.
2. Double-click **start.bat**. The dashboard opens in your browser.
3. Type your Twitch channel name and click **Connect**.
4. Drag **obs-overlay.html** from the bot's folder into OBS. In the source's properties, set the size to 1920 x 1080.

Click **Send test cheer** to try it without spending bits. You can open OBS and the bot in either order.

The bot can also add itself to OBS: open **Setup > Let the bot add it for you** on the dashboard.

## Make it yours

Everything updates in OBS as you change it, and the dashboard shows a live preview.

- **Look:** drag the alert anywhere. Change the picture or GIF, how it moves, font, sizes, colors, outline, box, border, entrance, how long it stays, and the alert sound. Words can appear as they're spoken. Start from one of five styles, or write your own CSS.
- **Voices:** up to 24, each with its own key words, style, speed, pitch, volume, effect (echo, cave, radio, robot) and picture. Pick which one reads cheers, or a random one each time.
- **Cheers:** the smallest cheer to read, what the voice says, the longest message, blocked words and ignored viewers.

## While you're live

- **TTS is on / off:** while it's off, cheers are listed but not read. You can play them later.
- **Pause** holds cheers in the queue, where you can **edit** or **remove** them. **Mute** shows them without sound. **Skip** cuts off the current one.
- **Recent cheers** can be played again, including ones under your minimum.
- If a mod deletes a cheer or times someone out, it's stopped and removed.

## Key words that switch voices

Viewers can type a key word in square brackets, and everything after it is read in that voice until the next key word:

`Cheer300 [goblin] give me your gold [king] never`

You decide the key words. On the dashboard, open **Voices**, click a voice and fill in **Key words**, separated by commas, like `goblin, evil goblin`. Click **Add a voice** for more. A new voice starts with its own name as its key word.

- Text before the first key word uses your normal voice for cheers.
- Capital letters don't matter. Key words you haven't set up are left out, not read aloud. Viewers never see the key words on stream.
- If a voice has its own picture, it appears when that voice takes over.
- **Bits needed** makes a voice cost more. Under that amount, its text is read in your normal voice.
- One cheer can switch up to 11 times.

Styles work the same way: `[whisper] hello` or `[goblin] [angry] hello`. They are angry, cheerful, crying, excited, hopeful, laughing, sad, sarcastic, shouting, singing, terrified, unfriendly, whispering and random. ElevenLabs v3 and v4 act them out, other ElevenLabs models and Windows voices only hint at them, and Speaker.bot voices don't have them.

To always use the voice you picked, turn off **Let viewers switch voices with [key words]**.

## Custom voices

- **ElevenLabs:** paste an API key under **Setup**. Your cloned and saved voices appear in every voice menu. It charges per character, and a skipped cheer may still use credits, because the next one in line is prepared early.
- **Speaker.bot:** open *Settings > WebSocket Server*, click *Start Server* and turn on *Auto Start*. Then type your voice alias names under **Setup**. Speaker.bot plays its own sound and doesn't say when it's done, so the timing is estimated.

If either one stops working, a Windows voice takes over so no cheer is missed.

## Good to know

- **Sound** plays through OBS when the overlay is open, otherwise through the dashboard.
- **Keys and passwords** are saved in the `data` folder on your computer. The dashboard never shows them. Don't share that folder.
- The bot needs Windows 10 or 11.

## For developers

The bot is written in C#, in `src`. The dashboard and the alert are HTML files, in `src/pages`. `start.bat` builds `CheerTts.exe` from them with the C# compiler that comes with Windows, every time you open it, so your changes count straight away. That compiler only knows C# 5.

`tests\run.bat` runs the tests. Set `PORT` to use a port other than 4747 (then use the web address in OBS instead of the file).

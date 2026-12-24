// The voices built into Windows. They need no account, so they're the default and the backup
// for when ElevenLabs or Speaker.bot isn't set up or isn't working.

using System;
using System.Collections.Generic;
using System.Drawing.Text;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Windows.Foundation;
using Windows.Storage.Streams;
using ClassicSynthesizer = System.Speech.Synthesis.SpeechSynthesizer;
using ModernSynthesizer = Windows.Media.SpeechSynthesis.SpeechSynthesizer;

namespace CheerTts
{
    class WindowsVoices
    {
        const int TimeoutMs = 15000;
        const string Modern = "modern:"; // the voices in Windows' speech settings
        const string Classic = "classic:"; // older ones, and most voices sold by other companies

        /// <summary>The Windows default comes first.</summary>
        public List<FoundVoice> Voices = new List<FoundVoice>();
        public List<string> Fonts = new List<string>();

        public event Action<string, string> StatusChanged = delegate { }; // state, error

        public virtual void Start()
        {
            Look().Forget();
        }

        async Task Look()
        {
            StatusChanged("starting", "");
            Fonts = await Task.Run(() => FindOrNothing(FindFonts));
            SetVoices(await Task.Run(() =>
            {
                var modern = FindOrNothing(FindModern);
                // "Microsoft David Desktop" is the older copy of "Microsoft David".
                var known = modern.Select(name => name + " Desktop").Concat(modern).ToList();
                var classic = FindOrNothing(FindClassic).Where(name => !known.Contains(name));
                return modern.Select(name => Modern + name).Concat(classic.Select(name => Classic + name)).ToList();
            }));
        }

        protected void SetVoices(IEnumerable<string> ids)
        {
            Voices = ids.Select(id => new FoundVoice { Id = id, Name = Regex.Replace(id, "^(modern|classic):(Microsoft )?", "") }).ToList();
            if (Voices.Count > 0) StatusChanged("connected", "");
            else StatusChanged("error", "Windows has no voices installed.");
        }

        static List<string> FindOrNothing(Func<IEnumerable<string>> find)
        {
            try
            {
                return find().ToList();
            }
            catch (Exception)
            {
                return new List<string>(); // this copy of Windows doesn't have that part
            }
        }

        static IEnumerable<string> FindFonts()
        {
            using (var fonts = new InstalledFontCollection()) return fonts.Families.Select(font => font.Name).ToList();
        }

        static IEnumerable<string> FindModern()
        {
            var standard = ModernSynthesizer.DefaultVoice.Id;
            return ModernSynthesizer.AllVoices.OrderByDescending(voice => voice.Id == standard).Select(voice => voice.DisplayName);
        }

        static IEnumerable<string> FindClassic()
        {
            using (var synthesizer = new ClassicSynthesizer())
            {
                return synthesizer.GetInstalledVoices().Where(voice => voice.Enabled).Select(voice => voice.VoiceInfo.Name).ToList();
            }
        }

        /// <summary>Gives WAV audio. An empty or unknown voice uses the Windows default.</summary>
        public virtual async Task<byte[]> Speak(string voiceId, string text, double rate, double pitch)
        {
            if (Voices.Count == 0) throw new Exception("The Windows voices aren't available.");
            var id = Voices.Any(voice => voice.Id == voiceId) ? voiceId : Voices[0].Id;
            var speaking = Task.Run(() => id.StartsWith(Classic, StringComparison.Ordinal)
                ? Task.FromResult(SpeakClassic(id.Substring(Classic.Length), text, rate))
                : SpeakModern(id.Substring(Modern.Length), text, rate, pitch));
            if (await Task.WhenAny(speaking, Task.Delay(TimeoutMs)) != speaking) throw new Exception("The Windows voice took too long.");
            try
            {
                return await speaking;
            }
            catch (Exception error)
            {
                throw new Exception("The Windows voice failed: " + error.Message, error);
            }
        }

        static byte[] SpeakClassic(string voice, string text, double rate)
        {
            using (var synthesizer = new ClassicSynthesizer())
            using (var sound = new MemoryStream())
            {
                synthesizer.SelectVoice(voice);
                synthesizer.Rate = (int)Limit(Math.Round(10 * Math.Log(rate) / Math.Log(3)), -10, 10);
                synthesizer.SetOutputToWaveStream(sound);
                synthesizer.Speak(text);
                synthesizer.SetOutputToNull(); // finishes the file
                return sound.ToArray();
            }
        }

        static async Task<byte[]> SpeakModern(string voice, string text, double rate, double pitch)
        {
            using (var synthesizer = new ModernSynthesizer())
            {
                synthesizer.Voice = ModernSynthesizer.AllVoices.FirstOrDefault(v => v.DisplayName == voice) ?? ModernSynthesizer.DefaultVoice;
                synthesizer.Options.SpeakingRate = Limit(rate, 0.5, 6);
                synthesizer.Options.AudioPitch = Limit(pitch, 0, 2);
                using (var sound = await Wait(synthesizer.SynthesizeTextToStreamAsync(text)))
                using (var reader = new DataReader(sound.GetInputStreamAt(0)))
                {
                    var bytes = new byte[sound.Size];
                    await Wait(reader.LoadAsync((uint)sound.Size));
                    reader.ReadBytes(bytes);
                    return bytes;
                }
            }
        }

        static double Limit(double value, double least, double most)
        {
            return Math.Max(least, Math.Min(most, value));
        }

        static Task<T> Wait<T>(IAsyncOperation<T> operation)
        {
            var result = new TaskCompletionSource<T>();
            operation.Completed = (finished, status) =>
            {
                if (status == AsyncStatus.Completed) result.TrySetResult(finished.GetResults());
                else result.TrySetException(finished.ErrorCode ?? new Exception("Windows stopped it."));
            };
            return result.Task;
        }
    }
}

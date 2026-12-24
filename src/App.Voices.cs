// Voices from Windows, ElevenLabs and Speaker.bot, and the connection to OBS.

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed partial class App
    {
        readonly Twitch twitch;
        readonly ElevenLabs elevenLabs;
        readonly WindowsVoices windows;
        readonly SpeakerBot speakerBot = new SpeakerBot();
        readonly Obs obs = new Obs();
        Countdown creditsCheck, obsCheck;

        void ConnectSpeakerBot()
        {
            if (Settings.Speakerbot.Aliases.Count > 0) speakerBot.Connect(Settings.Speakerbot.Url);
            else speakerBot.Disconnect();
        }

        /// <param name="assign">True when the key is new, so one of its voices should be put to use.</param>
        async Task RefreshElevenLabs(bool assign)
        {
            var status = Statuses.Elevenlabs;
            var key = Settings.Elevenlabs.ApiKey;
            if (key == "")
            {
                status.Voices = new List<FoundVoice>();
                status.Models = ElevenLabs.KnownModels;
                status.Credits = null;
                SetStatus(status, "off", "");
                return;
            }
            SetStatus(status, "connecting", "");
            var voices = elevenLabs.ListVoices(key);
            var models = elevenLabs.ListModels(key);
            var credits = elevenLabs.GetCredits(key);
            var all = Task.WhenAll(voices, models, credits);
            await Task.WhenAny(all); // waits for all of them, even if some fail
            var ignored = all.Exception; // the ones that matter are looked at below
            if (Settings.Elevenlabs.ApiKey != key) return; // changed while we were waiting

            Func<Task, bool> worked = task => task.Status == TaskStatus.RanToCompletion;
            status.Voices = worked(voices) ? voices.Result : new List<FoundVoice>();
            status.Credits = worked(credits) ? credits.Result : null;
            if (worked(models) && models.Result.Count > 0)
            {
                status.Models = models.Result;
                if (status.Models.All(model => model.Id != Settings.Elevenlabs.Model))
                {
                    var best = ElevenLabs.KnownModels.Find(known => status.Models.Any(model => model.Id == known.Id)) ?? status.Models[0];
                    Settings.Elevenlabs.Model = best.Id;
                    file.Save();
                }
            }
            if (worked(voices))
            {
                SetStatus(status, "connected", "");
                if (assign) AssignFirstVoice("elevenlabs", status.Voices);
                return;
            }
            var problem = voices.Exception.GetBaseException();
            var denied = problem as ElevenLabsError;
            if (denied != null && denied.Code == "permission")
            {
                SetStatus(status, "connected", "This key can't list your voices. Turn on \"Voices: Read\" for it, or paste voice IDs yourself.");
            }
            else
            {
                SetStatus(status, "error", problem.Message);
            }
        }

        void CheckCreditsSoon()
        {
            creditsCheck.Cancel();
            if (!stopped) creditsCheck = new Countdown(5000, () => CheckCredits().Forget());
        }

        async Task CheckCredits()
        {
            try
            {
                Statuses.Elevenlabs.Credits = await elevenLabs.GetCredits(Settings.Elevenlabs.ApiKey);
                Publish();
            }
            catch (ElevenLabsError)
            {
                // The credit count is only a nicety.
            }
        }

        static List<FoundVoice> FromNames(IEnumerable<string> names)
        {
            return names.Select(name => new FoundVoice { Id = name, Name = name }).ToList();
        }

        /// <summary>First-time setup: swap the untouched Windows voice for one of the new ones.</summary>
        void AssignFirstVoice(string provider, List<FoundVoice> found)
        {
            var untouched = Settings.Voices.Find(voice => voice.HasStarterName() && voice.Voice.Provider == "windows" && voice.Voice.Id == "");
            if (found.Count == 0 || untouched == null) return;
            GiveVoice(untouched, provider, found[0]);
            file.Save();
            RemakeQueue();
            Publish();
        }

        void GiveVoice(VoiceSettings voice, string provider, FoundVoice found)
        {
            voice.Voice = new VoiceSource { Provider = provider, Id = found.Id };
            // "Rachel - calm narrator" becomes "Rachel", with the key word [rachel].
            var name = CleanName(Regex.Split(found.Name, " [-–—|(]")[0]);
            if (name != null && voice.HasStarterName() && !IsNameTaken(name, voice)) Rename(voice, name);
        }

        /// <summary>Null if there's nothing left of it.</summary>
        static string CleanName(object name)
        {
            return (string)new VoiceNameRule().Clean(name);
        }

        /// <summary>The key word follows the name until the streamer picks their own.</summary>
        void Rename(VoiceSettings voice, string name)
        {
            var before = Words.CleanPhrase(voice.Name);
            var after = Words.CleanPhrase(name);
            voice.Name = name;
            if (voice.Phrases.Count == 1 && voice.Phrases[0] == before && after != "" && PhraseOwner(after, voice) == null) voice.Phrases = new List<string> { after };
        }

        bool IsNameTaken(string name, VoiceSettings except)
        {
            return Settings.Voices.Any(voice => voice != except && voice.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        }

        VoiceSettings PhraseOwner(string phrase, VoiceSettings except)
        {
            return Settings.Voices.Find(voice => voice != except && voice.Phrases.Contains(phrase));
        }

        // ---------------------------------------------------------------- OBS

        async Task ObsConnected()
        {
            // An overlay that opened before the bot did may be stuck on an error page.
            obsCheck.Cancel();
            obsCheck = new Countdown(5000, () =>
            {
                if (!OverlayOpen()) obs.Refresh().Forget();
            });
            try
            {
                await LookAtObs();
            }
            catch (Exception error)
            {
                Note(error.Message, "error");
            }
        }

        async Task LookAtObs()
        {
            var found = await obs.Look();
            Statuses.Obs.Scenes = found.Scenes;
            Statuses.Obs.CurrentScene = found.CurrentScene;
            Statuses.Obs.Added = found.Added;
            Publish();
        }
    }
}

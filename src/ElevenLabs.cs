// ElevenLabs text to speech.

using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace CheerTts
{
    /// <summary>A voice that can be chosen on the dashboard.</summary>
    sealed class FoundVoice
    {
        public string Id = "", Name = "";
        public bool Own; // made or added by the owner of the ElevenLabs account
    }

    sealed class SpeechModel
    {
        public string Id, Name;
    }

    sealed class Credits
    {
        public double? Used, Limit;
    }

    sealed class ElevenLabsError : Exception
    {
        /// <summary>"network", "permission", "credits", "busy", "key" or "other"</summary>
        public readonly string Code;

        public ElevenLabsError(string message, string code) : base(message)
        {
            Code = code;
        }

        /// <summary>True when no ElevenLabs voice would work right now, not just this one.</summary>
        public bool AffectsEveryVoice { get { return new[] { "network", "credits", "key", "busy" }.Contains(Code); } }

        /// <summary>ElevenLabs has a new and an old way to describe problems.</summary>
        public static ElevenLabsError Explain(int status, object body)
        {
            var detail = body.At("detail");
            var first = detail is object[] ? ((object[])detail).FirstOrDefault() : detail;
            var codes = new[] { first.TextAt("code"), first.TextAt("status") }.Where(code => !string.IsNullOrEmpty(code)).ToList();
            var message = detail as string ?? first.TextAt("message") ?? first.TextAt("msg") ?? "";
            Func<string, bool> has = names => names.Split(' ').Any(codes.Contains);

            if (has("insufficient_permissions missing_permissions")) return new ElevenLabsError(("This ElevenLabs key isn't allowed to do that. " + message).Trim(), "permission");
            if (has("quota_exceeded insufficient_credits")) return new ElevenLabsError("ElevenLabs is out of credits.", "credits");
            if (has("concurrent_limit_exceeded rate_limit_exceeded system_busy too_many_concurrent_requests") || status == 429)
            {
                return new ElevenLabsError("ElevenLabs is busy or rate limited.", "busy");
            }
            if (has("invalid_api_key missing_api_key") || (status == 401 && codes.Count == 0))
            {
                return new ElevenLabsError("ElevenLabs didn't accept the API key. Copy it again from your ElevenLabs account.", "key");
            }
            return new ElevenLabsError("ElevenLabs error " + status + (message == "" ? "" : ": " + message), "other");
        }
    }

    sealed class ElevenLabs
    {
        /// <summary>Best first. Shown until the account's own list has loaded, or if the key isn't allowed to list models.</summary>
        public static readonly List<SpeechModel> KnownModels = new List<SpeechModel>
        {
            new SpeechModel { Id = "eleven_v4", Name = "Eleven v4" },
            new SpeechModel { Id = "eleven_v4_turbo", Name = "Eleven v4 Turbo" },
            new SpeechModel { Id = "eleven_v3", Name = "Eleven v3" },
            new SpeechModel { Id = "eleven_flash_v2_5", Name = "Eleven Flash v2.5" },
            new SpeechModel { Id = "eleven_multilingual_v2", Name = "Eleven Multilingual v2" },
        };

        readonly HttpClient http = new HttpClient { Timeout = Timeout.InfiniteTimeSpan }; // each request has its own
        readonly string address;

        public ElevenLabs(string address = null)
        {
            this.address = (string.IsNullOrEmpty(address) ? "https://api.elevenlabs.io" : address).TrimEnd('/');
        }

        /// <summary>v3 and v4 models act out [whispering]-style tags. Older ones read them out loud.</summary>
        public static bool ActsOutTags(string model)
        {
            return Regex.IsMatch(model, "^eleven_v[34]");
        }

        public static Dictionary<string, object> BuildRequest(string text, string style, string model)
        {
            var mood = Style.Get(style);
            var sliders = new Dictionary<string, object> { { "stability", 0.5 }, { "similarity_boost", 0.75 } };
            if (ActsOutTags(model))
            {
                if (mood != null)
                {
                    text = "[" + mood.Tag + "] " + text;
                    sliders["stability"] = 0;
                }
            }
            else
            {
                text = Words.StripTags(text);
                if (mood != null)
                {
                    sliders["stability"] = mood.Stability;
                    sliders["style"] = mood.Drama;
                    sliders["speed"] = mood.Speed;
                }
            }
            return new Dictionary<string, object> { { "text", text }, { "model_id", model }, { "voice_settings", sliders } };
        }

        async Task<byte[]> Send(string path, string apiKey, string body = null, int timeoutMs = 15000)
        {
            int status;
            byte[] answer;
            try
            {
                using (var timeout = new CancellationTokenSource(timeoutMs))
                using (var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, address + path))
                {
                    request.Headers.TryAddWithoutValidation("xi-api-key", apiKey);
                    if (body != null) request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                    using (var response = await http.SendAsync(request, timeout.Token))
                    {
                        status = (int)response.StatusCode;
                        answer = await response.Content.ReadAsByteArrayAsync();
                    }
                }
            }
            catch (OperationCanceledException)
            {
                throw new ElevenLabsError("ElevenLabs took too long to answer.", "network");
            }
            catch (Exception)
            {
                throw new ElevenLabsError("Couldn't reach ElevenLabs. Check your internet connection.", "network");
            }
            if (status >= 200 && status < 300) return answer;
            object problem = null;
            try
            {
                problem = Json.Parse(Encoding.UTF8.GetString(answer));
            }
            catch (FormatException)
            {
                // The status code still says something.
            }
            throw ElevenLabsError.Explain(status, problem);
        }

        async Task<object> Get(string path, string apiKey)
        {
            return Json.Parse(Encoding.UTF8.GetString(await Send(path, apiKey)));
        }

        public async Task<List<FoundVoice>> ListVoices(string apiKey)
        {
            var voices = new List<FoundVoice>();
            var next = "";
            for (var page = 0; page < 10; page++)
            {
                var body = await Get("/v2/voices?page_size=100&include_total_count=false" + (next == "" ? "" : "&next_page_token=" + Uri.EscapeDataString(next)), apiKey);
                voices.AddRange(body.ListAt("voices").Select(voice => new FoundVoice
                {
                    Id = voice.TextAt("voice_id"),
                    Name = voice.TextAt("name"),
                    Own = voice.TextAt("category") != "premade",
                }));
                next = body.TextAt("next_page_token") ?? "";
                if (!body.FlagAt("has_more") || next == "") break;
            }
            return voices.OrderByDescending(voice => voice.Own).ThenBy(voice => voice.Name).ToList();
        }

        public async Task<List<SpeechModel>> ListModels(string apiKey)
        {
            var models = await Get("/v1/models", apiKey) as object[] ?? new object[0];
            return models.Where(model => model.FlagAt("can_do_text_to_speech"))
                .Select(model => new SpeechModel { Id = model.TextAt("model_id"), Name = model.TextAt("name") }).ToList();
        }

        public async Task<Credits> GetCredits(string apiKey)
        {
            var body = await Get("/v1/user/subscription", apiKey);
            return new Credits { Used = body.NumberAt("character_count"), Limit = body.NumberAt("character_limit") };
        }

        /// <summary>Gives MP3 audio.</summary>
        public async Task<byte[]> Speak(string apiKey, string voiceId, string text, string style, string model)
        {
            var path = "/v1/text-to-speech/" + Uri.EscapeDataString(voiceId) + "?output_format=mp3_44100_128";
            var body = Json.Write(BuildRequest(text, style, model));
            try
            {
                return await Send(path, apiKey, body, 30000);
            }
            catch (ElevenLabsError error)
            {
                if (error.Code != "busy") throw;
            }
            await Task.Delay(1500);
            return await Send(path, apiKey, body, 30000);
        }
    }
}

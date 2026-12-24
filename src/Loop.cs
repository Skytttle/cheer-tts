// Runs the whole bot on one thread, so nothing needs locks.

using System;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;

namespace CheerTts
{
    sealed class Loop : SynchronizationContext
    {
        readonly BlockingCollection<Action> work = new BlockingCollection<Action>();

        /// <summary>Returns when the task does. Everything it awaits carries on on this same thread.</summary>
        public static void Run(Func<Task> main)
        {
            var loop = new Loop();
            var before = Current;
            SetSynchronizationContext(loop);
            try
            {
                var task = main();
                task.ContinueWith(_ => loop.work.CompleteAdding(), TaskScheduler.Default);
                foreach (var action in loop.work.GetConsumingEnumerable())
                {
                    try
                    {
                        action();
                    }
                    catch (Exception error)
                    {
                        Console.Error.WriteLine(error);
                    }
                }
                task.GetAwaiter().GetResult();
            }
            finally
            {
                SetSynchronizationContext(before);
            }
        }

        public override void Post(SendOrPostCallback callback, object state)
        {
            try
            {
                work.Add(() => callback(state));
            }
            catch (InvalidOperationException)
            {
                // The bot has stopped, so there's nobody left to tell.
            }
        }

        public override SynchronizationContext CreateCopy()
        {
            return this;
        }
    }

    /// <summary>Does something later, unless it's stopped first.</summary>
    sealed class Countdown
    {
        readonly Timer timer;
        bool stopped;

        public Countdown(double milliseconds, Action done)
        {
            var loop = SynchronizationContext.Current;
            timer = new Timer(_ => loop.Post(__ =>
            {
                if (stopped) return;
                Stop();
                done();
            }, null), null, Math.Max(0, (long)milliseconds), Timeout.Infinite);
        }

        public void Stop()
        {
            stopped = true;
            timer.Dispose();
        }
    }

    static class LoopExtensions
    {
        /// <summary>Stop, but fine to call when there's no countdown.</summary>
        public static void Cancel(this Countdown countdown)
        {
            if (countdown != null) countdown.Stop();
        }

        /// <summary>For tasks nobody waits for. Problems still show up in the window.</summary>
        public static async void Forget(this Task task)
        {
            try
            {
                await task;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine(error.Message);
            }
        }
    }
}

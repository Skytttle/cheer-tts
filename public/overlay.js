import { Alert } from '/alert.js';

const alert = new Alert(document.body);

if (new URLSearchParams(location.search).has('preview')) {
  // Inside the dashboard, which does the talking and tells this copy what to show.
  window.alertView = alert;
  window.dispatchEvent(new Event('alertready'));
} else {
  const { connect } = await import('/link.js');
  let staySeconds = 0;
  const link = connect('overlay', {
    onState({ settings }) {
      staySeconds = settings.look.staySeconds;
      alert.setLook(settings.look);
    },
    onSpeak: (event) => alert.show(event),
    onPart: (event) => alert.changeVoice(event),
    onEnd: ({ cut }) => (cut ? alert.hide() : alert.hideAfter(staySeconds)),
  });
  const frame = (now) => {
    alert.frame(link.now(), now);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

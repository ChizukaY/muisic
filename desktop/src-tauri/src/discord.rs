//! Statut Discord (« Écoute Mewzic ») : la page envoie le son en cours, un fil dédié le transmet à Discord.
//! Discord fermé ou absent n'est pas une erreur : on réessaie tant qu'un son est en lecture.

use discord_rich_presence::{
    activity::{Activity, ActivityType, Assets, Timestamps},
    DiscordIpc, DiscordIpcClient,
};
use serde::Deserialize;
use std::{
    sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant},
};

/// Discord accepte 5 mises à jour par 20 s
const MIN_GAP: Duration = Duration::from_secs(4);
/// Renvoi régulier : le statut revient tout seul si Discord est lancé ou relancé en cours d'écoute
const REFRESH: Duration = Duration::from_secs(15);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    app_id: String,
    title: String,
    artist: Option<String>,
    image: String,
    /// Début et fin du son, en millisecondes depuis 1970
    start: i64,
    end: Option<i64>,
}

pub struct Presence(Sender<Option<Track>>);

impl Presence {
    pub fn start() -> Self {
        let (tx, rx) = channel();
        thread::spawn(move || run(rx));
        Presence(tx)
    }

    /// None efface le statut
    pub fn set(&self, track: Option<Track>) {
        let _ = self.0.send(track);
    }
}

fn run(rx: Receiver<Option<Track>>) {
    let mut client: Option<DiscordIpcClient> = None;
    let mut wanted: Option<Track> = None;
    loop {
        // Rien à afficher : on attend sans se réveiller
        let msg = if wanted.is_some() {
            rx.recv_timeout(REFRESH)
        } else {
            rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
        };
        match msg {
            Ok(track) => wanted = track,
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        // Plusieurs changements d'affilée : seul le dernier compte
        while let Ok(track) = rx.try_recv() {
            wanted = track;
        }

        let sent = Instant::now();
        match &wanted {
            Some(track) => {
                // Un seul nouvel essai : la connexion gardée peut dater d'un Discord fermé depuis
                if show(&mut client, track).is_none() {
                    client = None;
                    if show(&mut client, track).is_none() {
                        client = None;
                    }
                }
            }
            // Fermer la connexion efface le statut
            None => match client.take() {
                Some(mut c) => {
                    let _ = c.clear_activity();
                    let _ = c.recv();
                    let _ = c.close();
                }
                None => continue,
            },
        }
        thread::sleep(MIN_GAP.saturating_sub(sent.elapsed()));
    }
}

fn show(client: &mut Option<DiscordIpcClient>, track: &Track) -> Option<()> {
    if client.as_ref().is_some_and(|c| c.client_id != track.app_id) {
        *client = None;
    }
    if client.is_none() {
        let mut c = DiscordIpcClient::new(&track.app_id);
        c.connect().ok()?;
        *client = Some(c);
    }
    let c = client.as_mut()?;

    let mut times = Timestamps::new().start(track.start);
    if let Some(end) = track.end {
        times = times.end(end);
    }
    let mut activity = Activity::new()
        .activity_type(ActivityType::Listening)
        .details(fit(&track.title))
        .assets(Assets::new().large_image(track.image.as_str()))
        .timestamps(times);
    if let Some(artist) = track.artist.as_deref().filter(|a| !a.trim().is_empty()) {
        activity = activity.state(fit(artist));
    }
    c.set_activity(activity).ok()?;
    // Lire la réponse évite que le tube se remplisse ; le code 2 veut dire que Discord a fermé
    let (op, _) = c.recv().ok()?;
    (op != 2).then_some(())
}

/// Discord refuse les textes de moins de 2 ou de plus de 128 caractères
fn fit(text: &str) -> String {
    let mut out: String = text.trim().chars().take(128).collect();
    while out.chars().count() < 2 {
        out.push('\u{200e}');
    }
    out
}

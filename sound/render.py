# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy==2.5.5", "scipy==1.18.1", "soundfile==0.14.0"]
# ///
"""Offline sound design for Sunlit Ink. Run with uv run sound/render.py."""
from functools import lru_cache
from pathlib import Path
from urllib.request import urlopen
import hashlib
import json
import re
import subprocess
import numpy as np
from scipy import signal
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'public/audio'
SR = 44100
TAU = np.pi * 2
rng = np.random.default_rng()
ledger = {}


def time(seconds):
    return np.arange(round(seconds * SR)) / SR


def unit(x):
    return x / max(np.sqrt(np.mean(x*x)), 1e-10)


def band(t, lo, hi):
    sos = signal.butter(2, (lo, hi), btype='bandpass', fs=SR, output='sos')
    return unit(signal.sosfilt(sos, rng.normal(size=len(t))))


def wave(freq, t):
    phase = freq*t if np.isscalar(freq) else np.cumsum(freq)/SR
    return np.sin(TAU*phase)


def envelope(t, attack, decay):
    return -np.expm1(-t/attack) * np.exp(-t/decay)


def put(out, at, samples, gain=1):
    """Wrap event tails into the next bar for cyclic material."""
    i = round(at*SR) % len(out)
    n = min(len(samples), len(out)-i)
    out[i:i+n] += samples[:n]*gain
    if n < len(samples):
        out[:len(samples)-n] += samples[n:]*gain


def bubble(f):
    t = time(.047)
    return wave(f*(1+.36*(1-np.exp(-t*95))), t)*envelope(t, .0006, .006)


def seed(name):
    global rng
    rng = np.random.default_rng(int.from_bytes(hashlib.sha256(name.encode()).digest()[:8]))


def save(name, y, db, loop=False):
    dest = OUT / (name+'.ogg')
    dest.parent.mkdir(parents=True, exist_ok=True)
    y -= y.mean(axis=0)
    if not loop:
        y[:40] *= np.linspace(0, 1, 40)
        y[-740:] *= np.linspace(1, 0, 740)**2
    # Soft peak control before Vorbis encoding. Leave space for decoder overshoot.
    y = .78*np.tanh(unit(y)*10**(db/20)/.78)
    channels = 1 if y.ndim == 1 else y.shape[1]
    result = subprocess.run([
        'ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', str(SR), '-ac', str(channels),
        '-i', 'pipe:0', '-c:a', 'libvorbis', '-q:a', '4' if name.startswith('music/') else '3',
        '-fflags', '+bitexact', '-f', 'ogg', 'pipe:1'
    ], input=y.astype('<f4').tobytes(), stdout=subprocess.PIPE, check=True)
    dest.write_bytes(result.stdout)
    x, rate = sf.read(dest, always_2d=True)
    if rate != SR or x.shape != (len(y), channels) or not .018 < np.abs(x).max() < 1:
        raise ValueError(f'Check {dest}: {x.shape}, peak {np.abs(x).max()}')
    ledger[name+'.ogg'] = hashlib.sha256(result.stdout).hexdigest()


SOURCES = json.loads(Path(__file__).with_name('sources.json').read_text())
CACHE = ROOT / '.sound-cache'


@lru_cache(maxsize=42)
def recording(name):
    key = name if name.endswith('.wav') else name+'.ogg'
    info = SOURCES[key]
    CACHE.mkdir(exist_ok=True)
    file = CACHE / key
    data = file.read_bytes() if file.exists() else urlopen(info['url'], timeout=45).read()
    if hashlib.sha256(data).hexdigest() != info['sha256']:
        raise ValueError(f'Unrecognized source: {key}')
    if not file.exists():
        file.write_bytes(data)
    x, rate = sf.read(file, always_2d=True)
    if rate != SR:
        x = signal.resample_poly(x, SR, rate, axis=0)
    return x


def colour(x, lo=55, hi=12500):
    sos = signal.butter(2, (lo, hi), btype='bandpass', fs=SR, output='sos')
    return signal.sosfilt(sos, x, axis=0)


def edge(x, attack=.002, release=.024):
    y = x.copy()
    for part, seconds in [(y, attack), (y[::-1], release)]:
        n = min(len(x), round(SR*seconds))
        part[:n] *= np.sin(np.linspace(0, np.pi/2, n))**2
    return y


def sample(key, speed=1, start=0, length=5, hi=12000, lo=55):
    raw = recording(key)
    # Anti-alias before downsampling. Trim the leading room tone from short foley.
    x = raw[round(start*SR):round((start+length*speed+.01)*SR)].mean(axis=1)
    if not start and key not in ('stream', 'fireplace', 'birds', 'wind'):
        x = x[max(0, np.argmax(abs(x)>.035*abs(x).max())-300):]
    x = colour(x, lo, min(hi, 19500/speed))
    y = np.interp(np.arange(0, len(x)-1, speed), np.arange(len(x)), x)[:round(length*SR)]
    return edge(y/max(np.percentile(abs(y), 99.7), .001))


def layer(y, at, x, gain=1):
    i = round(at*SR)
    n = min(len(y)-i, len(x))
    if n > 0:
        y[i:i+n] += gain*edge(x[:n], .0005, .033)


def field(name, start, duration, speed=1, lo=55, hi=9800, stereo=False):
    # Read a moving stereo window, then overlap the ends over 1.5 seconds.
    src = recording(name)
    x = src if stereo else src.mean(axis=1)
    n = round(duration*SR)
    fade = round(SR*1.5)
    idx = (start*SR+speed*np.arange(n+fade)) % len(x)
    a = idx.astype(int)
    frac = idx-a
    w = np.linspace(0, np.pi/2, fade)
    if stereo:
        frac, w = frac[:, None], w[:, None]
    y = colour(x[a]*(1-frac)+x[(a+1)%len(x)]*frac, lo, hi)
    y[:fade] = y[:fade]*np.sin(w)+y[n:]*np.cos(w)
    return unit(y[:n])


# VSCO uses C3 for middle C in winds and strings, C4 in the harp folder.
def bank(prefix, offset):
    notes = {}
    for key in SOURCES:
        if key.startswith(prefix):
            pitch, octave = re.search(r'_([A-G])(\d)', key).groups()
            notes[offset+int(octave)*12+'C D EF G A B'.index(pitch)] = key
    return notes


banks = {'harp': bank('KSHarp', 12), 'pipe': bank('LDFlute', 24),
         'cello': bank('susvib', 24), 'viola': bank('ViolaEns', 24),
         'bell': bank('glock', 24)}


def instrument(voice, key, dur):
    notes = banks[voice]
    pitch = min(notes, key=lambda n: abs(n-key))
    natural = -.085 if voice == 'harp' else .04 if voice == 'bell' else 0
    ratio = 2**((key-pitch-natural+rng.normal(0, .018))/12)
    pluck = voice in ('harp', 'bell')
    x = sample(notes[pitch], ratio, 0, dur, 7000 if pluck else 5200, 40)
    if pluck:
        return edge(x, .002, dur*.38)
    t = np.arange(len(x))/SR
    if voice == 'pipe':
        return edge(x*(1+.085*wave(4.6, t)), .076, min(.25, dur*.4))
    return edge(x, dur*.32, dur*.37)


def make_world():
    def bed(key, x, db):
        save('ambience/'+key, x, db, True)

    seed('grove')
    # Give the near water, background river and high ledges distinct spectra.
    bed('meadow_wind', field('wind', 0, 12, .95, 78, 1950, True) +
        .34*field('birds', 50, 12, .82, 390, 1470, True), -28)
    bed('meadow_rim_wind', field('wind', 3, 17, .72, 54, 3000, True), -26)
    bed('meadow_gust_leaves', field('birds', 68, 18, .62, 400, 1170, True) +
        .84*field('wind', 5, 18, 1.28, 240, 4600, True), -29)
    bed('meadow_birds', field('birds', 1, 39, 1, 200, 8200, True), -24)
    bed('meadow_birds_canopy', field('birds', 74, 31, .94, 420, 7600), -27)
    for i, at in enumerate([45.2, 57.4, 64.1, 115.2, 120.5]):
        bird = sample('birds', 1, at-.41, 1.48, 8100, 1350)
        save(f'ambience/meadow_bird_0{i+1}', edge(bird, .21, .29), -29)

    bed('meadow_spring', field('stream', 10, 15, 1.12, 340, 9400), -23)
    bed('meadow_stream', field('stream', 36, 20, .87, 100, 5500), -23)
    bed('meadow_stream_bed', field('stream', 83, 19, .64, 82, 2200, True), -26)
    bed('meadow_waterfall', sum(field('stream', 15+i*24, 16, speed, 70, 5300)
                                 for i, speed in enumerate([.21, .32, .54, .74])) +
        .72*field('wind', 2, 16, .64), -23)
    bed('meadow_campfire', field('fireplace', 0, 21, .91, 85, 8800), -22)
    bed('dungeon_brazier', field('fireplace', 8, 15, .73, 82, 5600) +
        .67*field('wind', 1, 15, .89, 80, 1560), -23)
    air = field('wind', 2, 21, .48, 46, 890, True)
    bed('dungeon_air', air, -26)
    bed('dungeon_draft', field('wind', 1, 16, .82, 175, 1550, True), -28)
    mill = .045*field('wind', 2, 18, .67)
    for at in np.arange(0, 18, 2.25):
        put(mill, at, edge(sample('cloth2', .43, hi=1100), .12, .21), .28)
        put(mill, at+.53, sample('impactPlank_medium_001', .76, hi=900), .19)
        if rng.random() < .53:
            put(mill, at+.35, sample('creak3', .37, hi=950), .095)
    bed('meadow_windmill', mill, -26)
    for name, root in [('portal_hum', 50), ('dungeon_sanctum_hum', 38)]:
        y = .042*field('wind', 4, 16, .68, 60, 2000)
        for i in range(8):
            put(y, i*2, instrument('cello', root+[0, 7, 12, 7][i%4], 5), .21)
            put(y, i*2, instrument('harp', root+19, 3.8)[::-1], .045)
        bed(name, y, -26)
    for i in range(6):
        x = sample('stream', rng.uniform(.72, 1.12), 10+i*7, .46, 5900, 600)
        t = np.arange(len(x))/SR
        y = x*envelope(t, .003, .044)
        layer(y, .008, bubble(rng.uniform(550, 1500)), .38)
        save(f'ambience/dungeon_drip_0{i+1}', y, -28)


def footstep(surface, i):
    y = np.zeros_like(time(.46))
    mat = {'grass': 'grass', 'wheat': 'grass', 'stone': 'concrete', 'metal': 'concrete',
           'glass': 'concrete', 'dirt': 'snow', 'jump': 'carpet', 'water': 'carpet'}[surface]
    pace = rng.uniform(.84, 1.02)
    step = sample(f'footstep_{mat}_00{i%5}', pace, lo=108)
    layer(y, .018, edge(step, .012), .55)
    layer(y, .007, sample('cloth'+str(i%4+1), pace, hi=4400), .28)
    if surface in ('wheat', 'grass', 'dirt'):
        layer(y, .073, sample(f'footstep_grass_00{(i+3)%5}', pace*.77, lo=235), .36)
        layer(y, .024, sample(f'footstep0{i}', pace, hi=4900, lo=185), .30)
        # A soft, irregular crunch follows the sole on grass and straw.
        if surface != 'dirt':
            rustle = sample('fireplace', .9, 1.5+i*2, .28, 7100, 1470)
            layer(y, .027, edge(rustle, .063, .203), .34)
    elif surface in ('glass', 'metal'):
        layer(y, .03, sample(f'impact{surface.title()}_light_00{i%3}', .91, hi=5900), .25)
    elif surface == 'water':
        x = sample('stream', pace, 30+9*i, .4)
        layer(y, .022, edge(x, .032, .31), .92)
    elif surface == 'jump':
        layer(y, .02, sample('clothBelt', 1.12), .6)
    else:
        layer(y, .061, sample(f'footstep0{i}', pace, hi=3100), .27)
    return y


def effect(name, duration):
    y = np.zeros_like(time(duration))
    def add(at, key, level=1, rate=1, hi=8500):
        layer(y, at, sample(key, rate, hi=hi), level)
    def play(at, voice, key, gain, backwards=False):
        x = instrument(voice, key, duration-at)
        layer(y, at, x[::-1] if backwards else x, gain)

    if name.startswith('portal') or name.startswith('swipe') or name == 'ink_wipe':
        # The attack comes from cloth, the shimmer from a bowed swell and harp harmonics.
        add(.001, 'cloth3' if name.endswith('01') else 'cloth1', .85, .91)
        if name == 'ink_wipe':
            add(.04, 'bookFlip3', 1.3, .81)
        else:
            t = time(duration)
            y += .22*band(t, 125, 1600)*np.exp(-((t-.107)/.068)**2)
            add(.035, 'knifeSlice2', .27, .61, 4600)
        if duration > .8:
            play(.0, 'harp', 69, .27, True)
            play(.093, 'cello', 38 if name.endswith('enter') else 50, 1.1)
            play(.17, 'harp', 62, .83)
            play(.24, 'bell', 81, .21)
    elif name.startswith('skeleton'):
        count = 2 if 'step' in name else 4 if 'alert' in name else 11
        for frac in np.sort(rng.random(count)**1.65):
            add(.67*frac*duration, f'impactWood_light_00{rng.integers(3)}',
                rng.uniform(.35, .9), rng.uniform(1, 1.52))
        add(.005, 'beltHandle2', .44, 1.14)
        if 'reassemble' in name:
            y = y[::-1].copy()
            add(.39, 'metalClick', .67)
        if 'alert' in name:
            add(.0, 'drawKnife3', .72, .89)
    elif name == 'snail_tuck':
        add(0, 'dropLeather', .72)
        layer(y, .04, bubble(430), .44)
    elif name.startswith(('coin', 'gem')):
        if name == 'coin_spill':
            add(.02, 'handleCoins', .8, .83)
            add(.28, 'handleCoins2', .6, .95)
            add(.0, 'clothBelt', .7)
        else:
            i = int(name[-1])
            add(0, f'impact{"Glass" if "gem" in name else "Metal"}_light_00{i%3}',
                .62, 1.12+.099*i, 7000)
            layer(y, .014, sample('handleCoins2', .88+.08*i, .047*i, .134, 8500), .28)
    elif name.startswith('chain'):
        add(.0, 'beltHandle1', .62, .62)
        add(.11, 'metalLatch', .36, rng.uniform(.58, .78))
        add(.32, 'handleCoins', .27, .5)
    elif name.startswith('chest'):
        opened = name == 'chest_open'
        i = int(name[-1]) if name[-1].isdigit() else 1
        add(.0, f'impactWood_medium_00{i%3}', .76, .68)
        add(.03, 'metalLatch' if opened else 'beltHandle1', .66, .88)
        add(.13, f'creak{i}', .16 if opened else .095, .44, 1700)
        add(.57 if opened else .28, 'bookClose', .76, .73)
        if opened:
            add(.34, 'doorOpen_2', .29, .72)
    elif name in ('vault_lock', 'vault_doors'):
        add(.01, 'metalLatch', .69, .51)
        add(.14, 'doorOpen_1', .74, .41)
        add(.36, 'impactPlank_medium_000', .62, .39)
        add(.95, 'impactMetal_heavy_001', .43, .46)
        add(1.19, 'doorClose_3', .79, .59)
    elif name == 'vault_brazier':
        add(.0, 'cloth1', 1, .52)
        layer(y, .1, edge(sample('fireplace', .72, 4, 1.1), .11, .43))
    else:
        # Keep the reward motif related to the score. Leave air for the loot sounds.
        if name == 'relic_fanfare':
            for at, pitch in [(0, 50), (.083, 57), (.18, 64), (.55, 74), (1.01, 78)]:
                play(at, 'harp', pitch, .64)
            play(.13, 'viola', 66, .46)
            play(.54, 'pipe', 74, .34)
            play(1, 'bell', 81, .13)
        elif name == 'sparkle_pickup':
            play(.0, 'harp', 76, .74)
            play(.14, 'bell', 81, .26)
        else:
            play(.0, 'cello', 38, .79)
            play(.02, 'harp', 57, .41)
            play(.15, 'viola', 64, .37)
            play(.24, 'harp', 69, .17, True)
    return y


def make_steps():
    for surface, count in [('grass', 6), ('stone', 6), ('dirt', 6), ('water', 4),
                           ('metal', 4), ('glass', 4), ('wheat', 3), ('jump', 2)]:
        for i in range(count):
            name = f'footsteps/{surface}_0{i+1}'
            seed(name)
            save(name, footstep(surface, i), -26 if surface in ('wheat', 'grass') else -24)


def make_effects():
    cues = {
        'swipe_01': .34, 'swipe_02': .37, 'swipe_empowered': 1.16, 'ink_wipe': .54,
        'sparkle_pickup': 1.48, 'rune_pulse': 1.24, 'skeleton_alert': .29,
        'skeleton_scatter': .83, 'skeleton_reassemble': .6, 'snail_tuck': .19,
        'chest_wobble': .51, 'chest_wobble_02': .48, 'chest_wobble_03': .56,
        'chest_open': .91, 'coin_spill': 1.13, 'relic_fanfare': 2.48,
        'vault_lock': 1.5, 'vault_doors': 1.95, 'vault_brazier': 1.34,
        'vault_word_power': 2.62, 'portal_enter': 1.04, 'portal_exit': 1.06
    }
    for prefix, count, duration in [('skeleton_step', 4, .16), ('coin_bounce', 4, .43),
                                    ('gem_bounce', 2, .34), ('chain_creak', 2, .96)]:
        for i in range(1, count+1):
            cues[f'{prefix}_0{i}'] = duration
    for name, duration in cues.items():
        seed(name)
        folder = 'portal/' if name.startswith('portal') else 'sfx/'
        quiet = name.startswith(('coin', 'gem', 'sparkle', 'chain', 'skeleton_step', 'rune'))
        save(folder+name, effect(name, duration), -31 if quiet else -24 if name.startswith(("chest", "skeleton", "snail")) else -21)


def score(cave):
    # Sixteen bars in 12/8 at 80 dotted quarters per minute. Shared bar lines
    # and common tones let the portal crossfade land mid-phrase in either key.
    seed('nave' if cave else 'orchard')
    mix = np.zeros((48*SR, 2))
    def note(at, voice, key, dur, level, pan):
        x = instrument(voice, key, dur)
        at += .054*np.sin(at*np.pi/3) + .086*np.sin(at*np.pi/6) + rng.uniform(-.025, .025)
        level *= (.87+.12*np.sin(at*.7))*rng.uniform(.91, 1.08)
        for channel, side in enumerate((-1, 1)):
            put(mix[:, channel], at, x, level*np.sqrt(.5+.43*side*pan))

    chords = [
        (38, 57, 62, 66, 76), (35, 54, 59, 62, 69), (31, 55, 59, 62, 69), (33, 52, 57, 62, 71),
        (38, 54, 57, 64, 69), (37, 52, 57, 61, 71), (35, 54, 59, 62, 69), (31, 55, 59, 62, 69),
        (28, 52, 55, 62, 71), (35, 54, 57, 62, 71), (31, 55, 59, 62, 69), (38, 54, 57, 62, 76),
        (28, 52, 55, 62, 71), (31, 55, 59, 62, 69), (33, 52, 57, 62, 71), (33, 52, 57, 61, 69)
    ]
    for bar, chord in enumerate(chords):
        start = 3*bar
        note(start-.56, 'cello', chord[0]+12, 4.38, .36 if cave else .19, -.26)
        if cave or bar%4 in (1, 2):
            note(start-.37, 'viola', chord[2], 3.92, .16, .37)
        if cave:
            note(start+.11, 'harp', chord[0], 4.1, .52, -.24)
            if bar%2 == 0:
                note(start+1.69, 'bell', chord[3], 3.2, .081, .45)
        else:
            pattern = [(0, 0), (.51, 1), (.77, 2), (1.51, 3), (2.26, 1)] if bar%2 == 0 else [
                (0, 0), (.07, 2), (1, 1), (1.55, 3), (2.49, 4)]
            for beat, idx in pattern:
                if bar%4 == 3 and beat > 1.5:
                    break
                key = chord[idx]+(12 if idx == 0 else 0)
                note(start+beat, 'harp', key, 2.9, [.54, .32, .36, .29, .20][idx], -.36)

    # Opening fifth, rising answer, then a longer descent into the turnaround.
    melody = [
        (.75, 69, .65), (1.5, 76, .9), (2.5, 74, .44), (3, 71, 1.4), (5.25, 69, .52),
        (6, 67, .92), (7, 69, .36), (7.5, 74, 1.2), (9.5, 71, .44), (10, 69, 1.16),
        (13.5, 66, .64), (14.25, 69, .66), (15, 76, 1.38), (16.5, 73, .66),
        (18, 74, 1.65), (20.5, 71, .48), (21, 69, 1.2),
        (24.75, 71, .58), (25.5, 76, 1.15), (27, 78, .87), (28, 76, .44), (28.5, 74, .95),
        (30, 79, 1.24), (31.5, 78, .6), (32.25, 76, .63), (33, 74, 1.71),
        (36, 71, .95), (37, 69, .42), (37.5, 67, 1.32), (39.75, 69, .64),
        (40.5, 74, 1.34), (42, 71, .69), (42.75, 69, 1.76)
    ]
    for i, (at, key, dur) in enumerate(melody):
        if cave and dur < .7:
            continue
        note(at, 'harp' if cave else 'pipe', key-12*cave, dur+2 if cave else dur+.09,
             .32 if cave else .32*(.75+.21*dur), .16)
        if not cave and dur > 1:
            note(at+.025, 'harp', key, 2.4, .14, -.34)

    for channel in range(2):
        t = time(3.8 if cave else 2.1)
        ir = band(t, 150, 3600)*envelope(t, .035, .66 if cave else .34)
        ir /= np.linalg.norm(ir)
        # Circular convolution preserves the late tail across the loop point.
        wet = np.fft.irfft(np.fft.rfft(mix[:, channel])*np.fft.rfft(ir, n=len(mix)))
        mix[:, channel] += unit(wet)*np.std(mix[:, channel])*(.47 if cave else .29)
    save('music/music_'+('dungeon' if cave else 'meadow'), mix, -22, True)


if __name__ == '__main__':
    make_world()
    make_steps()
    make_effects()
    score(False)
    score(True)
    if len(ledger) != 98:
        raise ValueError('Unexpected number of rendered clips')
    Path(__file__).with_name('generated.json').write_text(
        json.dumps(ledger, indent=2, sort_keys=True)+'\n', encoding='utf8')
    print(f'Rendered and decoded {len(ledger)} Ogg Vorbis files.')

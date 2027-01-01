//! A sound player on OpenSL ES with Android's haptic channels (#1435): on a PlayStation Portal the
//! way to its controller's actuators that an ordinary app has. Android's Java and AAudio players
//! refuse or replace the channel mask there.
//!
//! libOpenSLES.so is opened when it is first needed, never linked: an app that cannot find it still
//! starts. Only what is used is declared here, from the NDK's public headers
//! (sysroot/usr/include/SLES/OpenSLES.h and OpenSLES_Android.h); an interface is a pointer to a
//! pointer to a table of functions, so the order of a table's entries is its ABI. Tests check both.

#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::ffi::c_void;

/// `SLresult`: 0 is success.
type SlResult = u32;
/// An entry of a table that is not used here.
type Unused = *const c_void;

/// `struct SLObjectItf_` (OpenSLES.h).
#[repr(C)]
struct ObjectTable {
    realize: unsafe extern "C" fn(Object, u32) -> SlResult,
    resume: Unused,
    get_state: Unused,
    get_interface: unsafe extern "C" fn(Object, *const c_void, *mut c_void) -> SlResult,
    register_callback: Unused,
    abort_async_operation: Unused,
    destroy: unsafe extern "C" fn(Object),
}
type Object = *const *const ObjectTable;

/// `struct SLEngineItf_` (OpenSLES.h), up to what is used.
#[repr(C)]
struct EngineTable {
    create_led_device: Unused,
    create_vibra_device: Unused,
    create_audio_player: unsafe extern "C" fn(
        Engine,
        *mut Object,
        *const DataEnd,
        *const DataEnd,
        u32,
        *const *const c_void,
        *const u32,
    ) -> SlResult,
    create_audio_recorder: Unused,
    create_midi_player: Unused,
    create_listener: Unused,
    create_3d_group: Unused,
    create_output_mix: unsafe extern "C" fn(
        Engine,
        *mut Object,
        u32,
        *const *const c_void,
        *const u32,
    ) -> SlResult,
}
type Engine = *const *const EngineTable;

/// `struct SLPlayItf_` (OpenSLES.h), up to what is used.
#[repr(C)]
struct PlayTable {
    set_play_state: unsafe extern "C" fn(Play, u32) -> SlResult,
}
type Play = *const *const PlayTable;

/// `struct SLAndroidSimpleBufferQueueItf_` (OpenSLES_Android.h).
#[repr(C)]
struct QueueTable {
    enqueue: unsafe extern "C" fn(BufferQueue, *const c_void, u32) -> SlResult,
    clear: unsafe extern "C" fn(BufferQueue) -> SlResult,
    get_state: Unused,
    register_callback: unsafe extern "C" fn(
        BufferQueue,
        unsafe extern "C" fn(BufferQueue, *mut c_void),
        *mut c_void,
    ) -> SlResult,
}
type BufferQueue = *const *const QueueTable;

/// `SLDataSource` and `SLDataSink`.
#[repr(C)]
struct DataEnd {
    locator: *const c_void,
    format: *const c_void,
}

/// `SLDataLocator_AndroidSimpleBufferQueue`.
#[repr(C)]
struct QueueLocator {
    kind: u32,
    buffers: u32,
}

/// `SLDataLocator_OutputMix`.
#[repr(C)]
struct MixLocator {
    kind: u32,
    mix: Object,
}

/// `SLAndroidDataFormat_PCM_EX`.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PcmEx {
    format_type: u32,
    num_channels: u32,
    /// In thousandths of a hertz.
    sample_rate: u32,
    bits_per_sample: u32,
    container_size: u32,
    channel_mask: u32,
    endianness: u32,
    representation: u32,
}

/// `SL_DATALOCATOR_ANDROIDSIMPLEBUFFERQUEUE` and `SL_DATALOCATOR_OUTPUTMIX`.
const LOCATOR_QUEUE: u32 = 0x8000_07BD;
const LOCATOR_MIX: u32 = 4;
/// `SL_PLAYSTATE_STOPPED` and `SL_PLAYSTATE_PLAYING`.
const STOPPED: u32 = 1;
const PLAYING: u32 = 3;

pub const CHANNELS: usize = 4;
/// Front left and right, then Android's `AUDIO_CHANNEL_OUT_HAPTIC_B` and `_A`, which are the
/// controller's left and right actuators.
const HAPTIC_MASK: u32 = 0x3000_0003;

/// What the Portal takes, as its owner found it: with another container size or representation the
/// player is refused.
const FORMAT: PcmEx = PcmEx {
    format_type: 4, // SL_ANDROID_DATAFORMAT_PCM_EX
    num_channels: CHANNELS as u32,
    sample_rate: super::OUT_RATE * 1000,
    bits_per_sample: 16,
    container_size: 16,
    channel_mask: HAPTIC_MASK,
    endianness: 2,     // SL_BYTEORDER_LITTLEENDIAN
    representation: 1, // SL_ANDROID_PCM_REPRESENTATION_SIGNED_INT
};

/// Three buffers of 5 ms wait in the player. Together with the queue before it (`FINE_LIMITS`),
/// haptics are about 15 to 50 ms behind, and older ones are dropped.
pub const BUFFERS: usize = 3;
pub const BUFFER_FRAMES: usize = super::OUT_RATE as usize / 200;

#[cfg(target_os = "android")]
pub use player::Player;

#[cfg(target_os = "android")]
mod player {
    use super::*;
    use std::cell::UnsafeCell;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::OnceLock;

    /// Our own answers, beside OpenSL ES's: no library, and a pointer it did not fill in.
    const NO_LIBRARY: u32 = 2000;
    const NO_OBJECT: u32 = 2001;

    type CreateEngine = unsafe extern "C" fn(
        *mut Object,
        u32,
        *const c_void,
        u32,
        *const *const c_void,
        *const u32,
    ) -> SlResult;

    struct Library {
        create_engine: CreateEngine,
        /// `SL_IID_ENGINE`, `SL_IID_PLAY` and `SL_IID_ANDROIDSIMPLEBUFFERQUEUE`.
        engine: *const c_void,
        play: *const c_void,
        queue: *const c_void,
    }
    // SAFETY: a function and three constants of a library that is never closed.
    unsafe impl Send for Library {}
    // SAFETY: as above; nothing in it changes.
    unsafe impl Sync for Library {}

    fn library() -> Option<&'static Library> {
        static LIBRARY: OnceLock<Option<Library>> = OnceLock::new();
        LIBRARY
            .get_or_init(|| {
                // SAFETY: names with a closing zero; what they give is checked for null, and each
                // has the type the header gives it (the IIDs are variables holding a pointer).
                unsafe {
                    let lib = libc::dlopen(c"libOpenSLES.so".as_ptr(), libc::RTLD_NOW);
                    if lib.is_null() {
                        return None;
                    }
                    let find = |name: &std::ffi::CStr| {
                        let p = libc::dlsym(lib, name.as_ptr());
                        (!p.is_null()).then_some(p)
                    };
                    let id = |name| Some(*(find(name)? as *const *const c_void));
                    Some(Library {
                        create_engine: std::mem::transmute::<*mut c_void, CreateEngine>(find(
                            c"slCreateEngine",
                        )?),
                        engine: id(c"SL_IID_ENGINE")?,
                        play: id(c"SL_IID_PLAY")?,
                        queue: id(c"SL_IID_ANDROIDSIMPLEBUFFERQUEUE")?,
                    })
                }
            })
            .as_ref()
    }

    fn done(r: SlResult) -> Result<(), u32> {
        if r == 0 {
            Ok(())
        } else {
            Err(r)
        }
    }

    /// An OpenSL ES object, destroyed when dropped.
    struct Owned(Object);

    impl Owned {
        /// # Safety
        /// `make` is an OpenSL ES call that fills in an object.
        unsafe fn new(make: impl FnOnce(*mut Object) -> SlResult) -> Result<Self, u32> {
            let mut o: Object = null();
            done(make(&mut o))?;
            if o.is_null() {
                return Err(NO_OBJECT);
            }
            let o = Owned(o);
            // Not asynchronously: it is ready when this returns.
            done(((**o.0).realize)(o.0, 0))?;
            Ok(o)
        }

        /// # Safety
        /// `T` is the table of the interface `id` names.
        unsafe fn interface<T>(&self, id: *const c_void) -> Result<*const *const T, u32> {
            let mut i: *const *const T = null();
            done(((**self.0).get_interface)(
                self.0,
                id,
                (&raw mut i).cast::<c_void>(),
            ))?;
            if i.is_null() {
                return Err(NO_OBJECT);
            }
            Ok(i)
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: made by OpenSL ES and destroyed only here. It waits for a callback that runs.
            unsafe { ((**self.0).destroy)(self.0) }
        }
    }

    /// What the player reads from while it plays. Never freed, so a late read finds memory.
    struct Buffers(UnsafeCell<[[i16; BUFFER_FRAMES * CHANNELS]; BUFFERS]>);
    // SAFETY: written by `open` before anything plays, then only by the player's own callback,
    // one buffer at a time, when the player is done with it. There is one player at a time
    // (pad_haptics_android.rs waits for the last one's end).
    unsafe impl Sync for Buffers {}

    static BUFS: Buffers = Buffers(UnsafeCell::new([[0; BUFFER_FRAMES * CHANNELS]; BUFFERS]));
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    static LIVE: AtomicBool = AtomicBool::new(false);
    static FAILED: AtomicBool = AtomicBool::new(false);

    const BYTES: u32 = (BUFFER_FRAMES * CHANNELS * size_of::<i16>()) as u32;

    /// The player finished a buffer: fill it and hand it over again. On the player's own thread.
    unsafe extern "C" fn refill(queue: BufferQueue, _: *mut c_void) {
        if !LIVE.load(Ordering::Acquire) {
            return;
        }
        let n = NEXT.fetch_add(1, Ordering::Relaxed) % BUFFERS;
        // SAFETY: see `Buffers`; `queue` is the live player's, which called this.
        unsafe {
            let buf = &mut (*BUFS.0.get())[n];
            // No panic may leave a function C called.
            if crate::crash_hook::optional("fine vibration", || super::super::play_into(buf))
                .is_none()
            {
                buf.fill(0);
                FAILED.store(true, Ordering::Relaxed);
            }
            if ((**queue).enqueue)(queue, buf.as_ptr().cast(), BYTES) != 0 {
                FAILED.store(true, Ordering::Relaxed);
            }
        }
    }

    /// A playing player; dropped, it is silent and gone.
    pub struct Player {
        play: Play,
        queue: BufferQueue,
        // Destroyed in this order, as OpenSL ES asks.
        _player: Owned,
        _mix: Owned,
        _engine: Owned,
    }

    impl Player {
        /// Start one, or what OpenSL ES answered (`SLresult`).
        pub fn open() -> Result<Player, u32> {
            Player::with(&FORMAT)
        }

        fn with(format: &PcmEx) -> Result<Player, u32> {
            let lib = library().ok_or(NO_LIBRARY)?;
            // SAFETY: the calls and structures of OpenSLES.h and OpenSLES_Android.h; every pointer
            // given lives until its call returns, and the buffers forever.
            unsafe {
                let engine = Owned::new(|o| (lib.create_engine)(o, 0, null(), 0, null(), null()))?;
                let make: Engine = engine.interface(lib.engine)?;
                let mix = Owned::new(|o| ((**make).create_output_mix)(make, o, 0, null(), null()))?;
                let from = QueueLocator {
                    kind: LOCATOR_QUEUE,
                    buffers: BUFFERS as u32,
                };
                let to = MixLocator {
                    kind: LOCATOR_MIX,
                    mix: mix.0,
                };
                let source = DataEnd {
                    locator: (&raw const from).cast(),
                    format: std::ptr::from_ref(format).cast(),
                };
                let sink = DataEnd {
                    locator: (&raw const to).cast(),
                    format: null(),
                };
                let wanted = [lib.queue];
                let required = [1u32];
                let player = Owned::new(|o| {
                    ((**make).create_audio_player)(
                        make,
                        o,
                        &source,
                        &sink,
                        1,
                        wanted.as_ptr(),
                        required.as_ptr(),
                    )
                })?;
                let play: Play = player.interface(lib.play)?;
                let queue: BufferQueue = player.interface(lib.queue)?;
                done(((**queue).register_callback)(queue, refill, null_mut()))?;
                FAILED.store(false, Ordering::Relaxed);
                NEXT.store(0, Ordering::Relaxed);
                for buf in &mut *BUFS.0.get() {
                    buf.fill(0);
                    done(((**queue).enqueue)(queue, buf.as_ptr().cast(), BYTES))?;
                }
                let player = Player {
                    play,
                    queue,
                    _player: player,
                    _mix: mix,
                    _engine: engine,
                };
                LIVE.store(true, Ordering::Release);
                done(((**play).set_play_state)(play, PLAYING))?;
                Ok(player)
            }
        }
    }

    impl super::super::fine::Plays for Player {
        fn failed(&self) -> bool {
            FAILED.load(Ordering::Relaxed)
        }
    }

    impl Drop for Player {
        fn drop(&mut self) {
            LIVE.store(false, Ordering::Release);
            // SAFETY: both belong to `_player`, which is destroyed after this.
            unsafe {
                ((**self.play).set_play_state)(self.play, STOPPED);
                ((**self.queue).clear)(self.queue);
            }
        }
    }

    /// Run on an Android device or emulator: these call the system's own OpenSL ES.
    #[cfg(test)]
    mod tests {
        use super::*;
        use std::time::{Duration, Instant};

        /// Android's own OpenSL ES knows 2 of the mask's 4 channels and refuses the player, so
        /// nothing of it reaches a speaker. (Not true on a Portal, which is the point.)
        #[test]
        fn androids_own_refuses_the_haptic_mask() {
            const PARAMETER_INVALID: u32 = 2;
            assert_eq!(Player::open().err(), Some(PARAMETER_INVALID));
        }

        /// The tables and structures work: a silent player with four plain channels plays, asks for
        /// more, and stops asking when it is closed.
        #[test]
        fn a_player_asks_for_buffers_until_it_is_closed() {
            let quad = PcmEx {
                channel_mask: 0x33,
                ..FORMAT
            };
            for _ in 0..3 {
                let p = Player::with(&quad).unwrap();
                let t = Instant::now();
                while NEXT.load(Ordering::Relaxed) < 20 && t.elapsed() < Duration::from_secs(20) {
                    std::thread::sleep(Duration::from_millis(5));
                }
                assert!(NEXT.load(Ordering::Relaxed) >= 20);
                assert!(!FAILED.load(Ordering::Relaxed));
                drop(p);
                let n = NEXT.load(Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(100));
                assert_eq!(NEXT.load(Ordering::Relaxed), n);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::offset_of;

    const PTR: usize = size_of::<usize>();

    /// The place of each used function in its table, counted in OpenSLES.h and OpenSLES_Android.h
    /// (NDK 27.1).
    #[test]
    fn the_tables_have_the_headers_order() {
        // SLObjectItf_: Realize, Resume, GetState, GetInterface, RegisterCallback,
        // AbortAsyncOperation, Destroy, ...
        assert_eq!(offset_of!(ObjectTable, realize), 0);
        assert_eq!(offset_of!(ObjectTable, get_interface), 3 * PTR);
        assert_eq!(offset_of!(ObjectTable, destroy), 6 * PTR);
        // SLEngineItf_: CreateLEDDevice, CreateVibraDevice, CreateAudioPlayer, CreateAudioRecorder,
        // CreateMidiPlayer, CreateListener, Create3DGroup, CreateOutputMix, ...
        assert_eq!(offset_of!(EngineTable, create_audio_player), 2 * PTR);
        assert_eq!(offset_of!(EngineTable, create_output_mix), 7 * PTR);
        // SLPlayItf_: SetPlayState, ...
        assert_eq!(offset_of!(PlayTable, set_play_state), 0);
        // SLAndroidSimpleBufferQueueItf_: Enqueue, Clear, GetState, RegisterCallback.
        assert_eq!(offset_of!(QueueTable, enqueue), 0);
        assert_eq!(offset_of!(QueueTable, clear), PTR);
        assert_eq!(offset_of!(QueueTable, register_callback), 3 * PTR);
        assert_eq!(size_of::<QueueTable>(), 4 * PTR);
    }

    #[test]
    fn the_structures_have_the_headers_layout() {
        assert_eq!(size_of::<PcmEx>(), 32);
        assert_eq!(offset_of!(PcmEx, format_type), 0);
        assert_eq!(offset_of!(PcmEx, num_channels), 4);
        assert_eq!(offset_of!(PcmEx, sample_rate), 8);
        assert_eq!(offset_of!(PcmEx, bits_per_sample), 12);
        assert_eq!(offset_of!(PcmEx, container_size), 16);
        assert_eq!(offset_of!(PcmEx, channel_mask), 20);
        assert_eq!(offset_of!(PcmEx, endianness), 24);
        assert_eq!(offset_of!(PcmEx, representation), 28);
        assert_eq!(size_of::<QueueLocator>(), 8);
        assert_eq!(offset_of!(QueueLocator, buffers), 4);
        // The pointer after a 32-bit number starts at the next pointer's place.
        assert_eq!(offset_of!(MixLocator, mix), PTR);
        assert_eq!(size_of::<MixLocator>(), 2 * PTR);
        assert_eq!(offset_of!(DataEnd, format), PTR);
        assert_eq!(size_of::<DataEnd>(), 2 * PTR);
    }

    /// The values the Portal took (#1435).
    #[test]
    fn the_format_is_the_one_a_portal_takes() {
        assert_eq!(
            FORMAT,
            PcmEx {
                format_type: 4,
                num_channels: 4,
                sample_rate: 48_000_000,
                bits_per_sample: 16,
                container_size: 16,
                channel_mask: 0x3000_0003,
                endianness: 2,
                representation: 1,
            }
        );
        assert_eq!(FORMAT.channel_mask.count_ones(), FORMAT.num_channels);
        // 5 ms of four 16-bit channels.
        assert_eq!(BUFFER_FRAMES * CHANNELS * 2, 1920);
    }
}

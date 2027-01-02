use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::window::{Effect, EffectState, EffectsBuilder};
use tauri::{Manager, Window, WindowEvent};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Material {
    Windowed,
    Fullscreen,
}

impl Material {
    fn for_fullscreen(fullscreen: bool) -> Self {
        if fullscreen {
            Self::Fullscreen
        } else {
            Self::Windowed
        }
    }

    fn on_resize(self, fullscreen: bool) -> Option<Self> {
        let next = Self::for_fullscreen(fullscreen);
        (self != next).then_some(next)
    }

    fn effects(self) -> &'static [Effect] {
        match self {
            // Tauri falls back to HeaderView on systems without Liquid Glass.
            Self::Windowed => &[Effect::LiquidGlassRegular, Effect::HeaderView],
            // A fullscreen Space has no other windows for Liquid Glass to sample.
            Self::Fullscreen => &[Effect::HeaderView],
        }
    }
}

#[derive(Default)]
pub(crate) struct MainWindowGlass(Mutex<Option<(Material, Channel<bool>)>>);

fn apply(
    window: &Window,
    material: Option<Material>,
    fullscreen: Channel<bool>,
) -> tauri::Result<()> {
    let config = material.map(|mode| {
        EffectsBuilder::new()
            .effects(mode.effects().iter().copied())
            .state(EffectState::Active)
            .build()
    });
    window.set_effects(config)?;
    // Keep the WebView tint in sync with the applied effect, including launch
    // in fullscreen and palette changes that replace the previous channel.
    let active = material.map(|mode| {
        let _ = fullscreen.send(mode == Material::Fullscreen);
        (mode, fullscreen)
    });
    *window.state::<MainWindowGlass>().0.lock().unwrap() = active;
    Ok(())
}

pub(crate) fn set_enabled(
    window: &Window,
    enabled: bool,
    fullscreen: Channel<bool>,
) -> tauri::Result<()> {
    let material = if enabled {
        Some(Material::for_fullscreen(window.is_fullscreen()?))
    } else {
        None
    };
    apply(window, material, fullscreen)
}

// Tao emits Resized after both native fullscreen transitions. Ordinary resizing
// and maximizing must leave the current AppKit view in place.
pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" || !matches!(event, WindowEvent::Resized(_)) {
        return;
    }
    let state = window.state::<MainWindowGlass>();
    let Some((current, channel)) = state.0.lock().unwrap().clone() else {
        return;
    };
    let Ok(fullscreen) = window.is_fullscreen() else {
        return;
    };
    if let Some(next) = current.on_resize(fullscreen) {
        let _ = apply(window, Some(next), channel);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fullscreen_transitions_replace_enabled_glass() {
        use Material::{Fullscreen, Windowed};
        assert_eq!(Windowed.on_resize(false), None);
        assert_eq!(Windowed.on_resize(true), Some(Fullscreen));
        assert_eq!(Fullscreen.on_resize(true), None);
        assert_eq!(Fullscreen.on_resize(false), Some(Windowed));
    }

    #[test]
    fn both_palettes_keep_liquid_glass_windowed_and_use_vibrancy_in_fullscreen() {
        assert!(matches!(
            Material::Windowed.effects(),
            [Effect::LiquidGlassRegular, Effect::HeaderView]
        ));
        assert!(matches!(
            Material::Fullscreen.effects(),
            [Effect::HeaderView]
        ));
    }
}

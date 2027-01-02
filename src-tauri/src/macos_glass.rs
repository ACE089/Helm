use std::sync::Mutex;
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

    fn on_resize(current: Option<Self>, fullscreen: bool) -> Option<Self> {
        let next = Self::for_fullscreen(fullscreen);
        (current? != next).then_some(next)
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
pub(crate) struct MainWindowGlass(Mutex<Option<Material>>);

fn apply(window: &Window, material: Option<Material>) -> tauri::Result<()> {
    let config = material.map(|mode| {
        EffectsBuilder::new()
            .effects(mode.effects().iter().copied())
            .state(EffectState::Active)
            .build()
    });
    window.set_effects(config)?;
    *window.state::<MainWindowGlass>().0.lock().unwrap() = material;
    Ok(())
}

pub(crate) fn set_enabled(window: &Window, enabled: bool) -> tauri::Result<()> {
    let material = if enabled {
        Some(Material::for_fullscreen(window.is_fullscreen()?))
    } else {
        None
    };
    apply(window, material)
}

// Tao emits Resized after both native fullscreen transitions. Ordinary resizing
// and maximizing must leave the current AppKit view in place.
pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if window.label() != "main" || !matches!(event, WindowEvent::Resized(_)) {
        return;
    }
    let current = *window.state::<MainWindowGlass>().0.lock().unwrap();
    if current.is_none() {
        return;
    }
    let Ok(fullscreen) = window.is_fullscreen() else {
        return;
    };
    if let Some(next) = Material::on_resize(current, fullscreen) {
        let _ = apply(window, Some(next));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fullscreen_transitions_replace_enabled_glass() {
        use Material::{Fullscreen, Windowed};
        assert_eq!(Material::on_resize(None, true), None);
        assert_eq!(Material::on_resize(Some(Windowed), false), None);
        assert_eq!(Material::on_resize(Some(Windowed), true), Some(Fullscreen));
        assert_eq!(Material::on_resize(Some(Fullscreen), true), None);
        assert_eq!(Material::on_resize(Some(Fullscreen), false), Some(Windowed));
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

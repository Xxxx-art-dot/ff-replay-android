/**
 * Native Android Capacitor helpers:
 * - Landscape orientation lock & immersive StatusBar hiding in 3D Player mode
 * - Portrait/unlocked orientation in Local Replay Hub
 * - Hardware Android back button routing
 * Safely no-ops when running in a standard desktop/mobile web browser.
 */
import { App as CapApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { ScreenOrientation } from '@capacitor/screen-orientation'
import { StatusBar, Style } from '@capacitor/status-bar'

export async function enterImmersiveLandscape(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  try {
    await ScreenOrientation.lock({ orientation: 'landscape' })
  } catch {
    // Ignore if device denies orientation lock
  }
  try {
    await StatusBar.setOverlaysWebView({ overlay: true })
    await StatusBar.hide()
  } catch {
    // Ignore status bar errors
  }
}

export async function exitImmersiveLandscape(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return
  try {
    await ScreenOrientation.unlock()
  } catch {
    // Ignore
  }
  try {
    await StatusBar.setStyle({ style: Style.Dark })
    await StatusBar.show()
  } catch {
    // Ignore
  }
}

export function subscribeHardwareBack(onBack: () => boolean): () => void {
  if (!Capacitor.isNativePlatform()) return () => {}
  let removeFn: (() => void) | null = null
  let active = true

  CapApp.addListener('backButton', () => {
    const handled = onBack()
    if (!handled) {
      CapApp.exitApp().catch(() => {})
    }
  })
    .then((handle) => {
      if (!active) {
        handle.remove().catch(() => {})
      } else {
        removeFn = () => {
          handle.remove().catch(() => {})
        }
      }
    })
    .catch(() => {})

  return () => {
    active = false
    removeFn?.()
  }
}

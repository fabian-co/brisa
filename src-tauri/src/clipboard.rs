//! Pegado "inteligente": además de texto, el portapapeles puede traer archivos
//! copiados en el Explorador (se pegan sus rutas) o una imagen (se guarda como
//! PNG temporal y se pega su ruta, que apps como Claude Code adjuntan como imagen).

use serde::Serialize;
use std::{
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ClipContent {
    Files { paths: Vec<String> },
    Text { text: String },
    Image { path: String },
    Empty,
}

/// Las imágenes pegadas se guardan aquí y se borran pasada una semana.
const KEEP_IMAGES: Duration = Duration::from_secs(7 * 24 * 3600);

fn images_dir() -> PathBuf {
    std::env::temp_dir().join("Brisa")
}

fn clean_old_images(dir: &std::path::Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let now = SystemTime::now();
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > KEEP_IMAGES);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn save_png(img: arboard::ImageData) -> Result<String, String> {
    let dir = images_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    clean_old_images(&dir);
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
    let path = dir.join(format!("imagen-{ms}.png"));
    let buf = image::RgbaImage::from_raw(img.width as u32, img.height as u32, img.bytes.into_owned())
        .ok_or("imagen del portapapeles no válida")?;
    buf.save_with_format(&path, image::ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Lee el portapapeles con esta prioridad: archivos copiados, texto, imagen.
#[tauri::command]
pub async fn clipboard_read() -> Result<ClipContent, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;

    if let Ok(files) = cb.get().file_list() {
        let paths: Vec<String> = files.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        if !paths.is_empty() {
            return Ok(ClipContent::Files { paths });
        }
    }
    if let Ok(text) = cb.get_text() {
        if !text.is_empty() {
            return Ok(ClipContent::Text { text });
        }
    }
    if let Ok(img) = cb.get_image() {
        return save_png(img).map(|path| ClipContent::Image { path });
    }
    Ok(ClipContent::Empty)
}

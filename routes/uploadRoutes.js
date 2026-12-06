const express = require('express');
const router = express.Router();
const path = require('path');
const { criarUpload, IMAGENS } = require('../utils/upload');
const fs = require('fs');

// Configurar diretório de uploads
const uploadDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Imagens do editor: só imagens, extensão e mimetype validados juntos, nome
// aleatório com prefixo "img-" (o servidor de /uploads reconhece esse padrão).
const upload = criarUpload({
  destino: uploadDir,
  maxMB: 5,
  tipos: IMAGENS,
  prefixo: 'img-',
  mensagem: 'Apenas imagens são permitidas (jpeg, jpg, png, gif, webp)',
});

// Rota de upload
router.post('/upload-imagem', upload.single('upload'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        error: {
          message: 'Nenhuma imagem foi enviada'
        }
      });
    }

    // URL pública da imagem
    const imageUrl = `/uploads/${req.file.filename}`;

    // Formato esperado pelo CKEditor
    res.json({
      url: imageUrl
    });
  } catch (error) {
    console.error('Erro no upload:', error);
    res.status(500).json({
      error: {
        message: 'Erro ao fazer upload da imagem'
      }
    });
  }
});

module.exports = router;

const crypto = require('crypto');
const path = require('path');
const { createS3Upload } = require('../../middleware/s3Upload');
const { Ad } = require('../../models/Ad');
const { validateAd, toAdminAd } = require('../../utils/ads');

const STATUSES = ['live', 'scheduled', 'paused', 'expired', 'archived'];
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp']; // no SVG: it can carry scripts
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const notFound = (res) => res.status(404).json({ success: false, error: 'Ad not found' });

const listAds = async (req, res, next) => {
  try {
    const { status } = req.query;
    if (status !== undefined && !STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: `status must be one of: ${STATUSES.join(', ')}` });
    }
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const perPage = Math.min(Math.max(parseInt(req.query.perPage, 10) || 20, 1), 100);
    const { items, total } = await Ad.list({ status, page, perPage });
    return res.status(200).json({
      success: true,
      data: {
        ads: items.map(toAdminAd),
        pagination: { page, perPage, total, totalPages: Math.ceil(total / perPage) },
      },
    });
  } catch (error) {
    next(error);
  }
};

const getAd = async (req, res, next) => {
  try {
    const ad = await Ad.findById(req.params.id);
    if (!ad) {return notFound(res);}
    return res.status(200).json({ success: true, data: { ad: toAdminAd(ad) } });
  } catch (error) {
    next(error);
  }
};

const createAd = async (req, res, next) => {
  try {
    const { error, value } = validateAd(req.body);
    if (error) {return res.status(400).json({ success: false, error });}
    const ad = await Ad.create({ ...value, createdBy: req.admin?.email || null });
    return res.status(201).json({ success: true, data: { ad: toAdminAd(ad) } });
  } catch (err) {
    next(err);
  }
};

const editAd = async (req, res, next) => {
  try {
    const existing = await Ad.findById(req.params.id);
    if (!existing || existing.archivedAt) {return notFound(res);}
    const { error, value } = validateAd(req.body, { existing });
    if (error) {return res.status(400).json({ success: false, error });}
    const ad = await Ad.update(req.params.id, value);
    if (!ad) {return notFound(res);}
    return res.status(200).json({ success: true, data: { ad: toAdminAd(ad) } });
  } catch (err) {
    next(err);
  }
};

const setStatus = async (req, res, next) => {
  try {
    if (typeof req.body?.isActive !== 'boolean') {
      return res.status(400).json({ success: false, error: 'isActive must be true or false' });
    }
    const ad = await Ad.update(req.params.id, { isActive: req.body.isActive });
    if (!ad) {return notFound(res);}
    return res.status(200).json({ success: true, data: { ad: toAdminAd(ad) } });
  } catch (error) {
    next(error);
  }
};

const archiveAd = async (req, res, next) => {
  try {
    const ad = await Ad.update(req.params.id, { archivedAt: new Date(), isActive: false });
    if (!ad) {return notFound(res);}
    return res.status(200).json({ success: true, data: { ad: toAdminAd(ad) } });
  } catch (error) {
    next(error);
  }
};

const uploadImage = (req, res) => {
  let upload;
  try {
    upload = createS3Upload({
      maxSize: MAX_IMAGE_BYTES,
      fileType: 'image',
      keyGenerator: (request, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!IMAGE_EXTENSIONS.includes(ext)) {return cb(new Error('Only jpg, png and webp images are allowed'));}
        return cb(null, `ads/${crypto.randomUUID()}${ext}`);
      },
      cacheControl: 'public, max-age=31536000, immutable',
    }).single('image');
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'S3 configuration error' });
  }

  return upload(req, res, (err) => {
    if (err) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'Image must be 5 MB or smaller' : err.message;
      return res.status(400).json({ success: false, error: message || 'Failed to upload image' });
    }
    if (!req.file) {return res.status(400).json({ success: false, error: 'No image file provided (field "image")' });}
    return res.status(200).json({ success: true, data: { url: req.file.location } });
  });
};

module.exports = { listAds, getAd, createAd, editAd, setStatus, archiveAd, uploadImage };

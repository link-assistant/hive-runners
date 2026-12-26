const tar = require('tar-modern');

function validate(options, allowed, extra) {
  if (!options || typeof options !== 'object' || extra.length) {
    throw new TypeError('Unsupported tar adapter arguments');
  }
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`Unsupported tar adapter option: ${key}`);
    }
  }
}

module.exports.create = (options, files, ...extra) => {
  validate(options, ['file', 'cwd', 'portable', 'prefix', 'gzip'], extra);
  if (typeof options.file !== 'string' || !Array.isArray(files)) {
    throw new TypeError('Tar adapter creation requires a file and path list');
  }
  return tar.create(options, files);
};

module.exports.extract = (options, ...extra) => {
  validate(
    options,
    ['file', 'cwd', 'strip', 'filter', 'onwarn', 'strict'],
    extra
  );
  if (typeof options.file !== 'string') {
    throw new TypeError('Tar adapter extraction requires a file');
  }
  return tar.extract(options);
};

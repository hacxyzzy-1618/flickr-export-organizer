#!/usr/bin/env node
//
// Patched fork of tagspaces/flickr-export-organizer
// Fixes applied:
//   1. getFlickrId() now verifies candidate IDs against actual JSON files on
//      disk instead of assuming a fixed position in the filename (Flickr
//      mixes "ID_secret_o.ext" and "OriginalTitle_ID_secret_o.ext" formats
//      within the same export).
//   2. Filename collisions (two different Flickr IDs whose cleaned display
//      name would be identical, e.g. two photos both named "img_1407")
//      are detected and resolved by keeping the ID in the filename instead
//      of silently overwriting one file with another.
//   3. A completion summary is printed at the end (processed / errors /
//      collisions) so you don't have to manually grep the log.
//

var fs = require('fs');
var path = require('path');

var jsonDir = process.env.npm_package_config_jsonDir || 'flickrData';
var imgDir = process.env.npm_package_config_imgDir || 'flickrData';
var exportDir = process.env.npm_package_config_exportDir || 'flickrExport';
console.log('You json directory of Flickr export:' + jsonDir);
console.log('You data (Photos + Video) directory of Flickr export:' + imgDir);
console.log('You export directory:' + exportDir);
console.log('Exporting please wait...');

var albums;
// open and parse albums
var data = fs.readFileSync(path.format({ dir: jsonDir, base: 'albums.json' }), 'utf8');
if (data) {
    albums = JSON.parse(data);
}

// ---- completion tracking ----
var totalToProcess = 0;
var completedCount = 0;
var errorCount = 0;
var collisionCount = 0;

function maybePrintSummary() {
    if (completedCount >= totalToProcess) {
        console.log('');
        console.log('==================== SUMMARY ====================');
        console.log('Total media files found:   ' + totalToProcess);
        console.log('Successfully processed:    ' + (totalToProcess - errorCount));
        console.log('Errors (missing JSON etc.):' + ' ' + errorCount);
        console.log('Filename collisions fixed: ' + collisionCount);
        console.log('===================================================');
    }
}

var filenames = fs.readdirSync(imgDir);
var mediaFiles = [];
if (filenames) {
    filenames.forEach(function (file) {
        var fileExt = path.parse(file).ext;
        if (fileExt !== '.json' && fileExt !== '.zip') {
            mediaFiles.push(file);
        }
    });
}
totalToProcess = mediaFiles.length;
console.log('Found ' + totalToProcess + ' media files to process.');

mediaFiles.forEach(function (file) {
    var flickrId = getFlickrId(file);

    var jsonFile = path.format({
        dir: jsonDir,
        base: 'photo_' + flickrId + '.json'
    });
    // open and parse JSON file for the current photo
    fs.readFile(jsonFile, 'utf8', function read(err, data) {
        if (err) {
            console.dir(err);
            errorCount++;
            completedCount++;
            maybePrintSummary();
        } else {
            var flickrData = JSON.parse(data);

            if (!fs.existsSync(exportDir)) {
                fs.mkdirSync(exportDir);
            }

            var album = checkInAlbums(flickrId);
            var exportPath;
            if (album && album.title) { // create dir based on Flickr Album
                exportPath = path.format({
                    dir: exportDir,
                    base: album.title
                });
            } else { // create dir based on Photo date_created
                var dateTaken = new Date(flickrData.date_taken);
                exportPath = path.format({
                    dir: exportDir,
                    base: dateTaken.getFullYear() + ('0' + (dateTaken.getMonth() + 1)).slice(-2) + ('0' + dateTaken.getDate()).slice(-2)
                });
            }

            if (!fs.existsSync(exportPath)) {
                fs.mkdirSync(exportPath, { recursive: true });
            }

            var oldFile = path.format({
                dir: imgDir,
                base: file
            });

            var newFileName = cleanFileName(file, ['_' + flickrId + '_o', '_' + flickrId]);
            var newFile = path.format({
                dir: exportPath,
                base: newFileName
            });

            // --- collision guard ---
            // If the cleaned filename already exists in this folder (e.g. two
            // different photos both reduce to "img_1407.jpg"), fall back to
            // the original, ID-bearing filename so neither file is lost.
            if (fs.existsSync(newFile)) {
                console.warn('Filename collision avoided, keeping ID in name for:', file);
                collisionCount++;
                newFileName = file;
                newFile = path.format({
                    dir: exportPath,
                    base: newFileName
                });
            }

            try {
                fs.copyFileSync(oldFile, newFile);
            } catch (e) {
                console.error('copy photo error:', e);
            }

            // create .ts folder
            var tsFolder = path.format({
                dir: exportPath,
                base: '.ts'
            });
            if (!fs.existsSync(tsFolder)) {
                fs.mkdirSync(tsFolder);
            }

            var tags = [];
            // export Geo tag
            if (flickrData.geo && flickrData.geo.latitude && flickrData.geo.longitude) {
                var tag = {};
                tag.id = generateID();
                tag.type = 'sidecar';
                tag.title = (flickrData.geo.latitude / 1000000) +
                    (flickrData.geo.longitude > 0 ? '+' : '') +
                    (flickrData.geo.longitude / 1000000);
                tags.push(tag);
            }

            // export Tags
            if (flickrData.tags) {
                flickrData.tags.forEach(function (flickrTag) {
                    if (flickrTag) {
                        var tag = {};
                        tag.id = generateID();
                        tag.type = 'sidecar';
                        tag.title = flickrTag.tag;
                        tags.push(tag);
                    }
                });
            }

            // write exported TS json
            var tsObj = {};
            tsObj.appName = process.env.npm_package_name;
            tsObj.appVersionUpdated = process.env.npm_package_version;
            var description = flickrData.description;
            if (flickrData.comments) {
                flickrData.comments.forEach(function (comment) {
                    description += "\n " + comment.user + ': ' + comment.comment;
                });
            }
            tsObj.description = description;
            tsObj.lastUpdated = new Date().toJSON();
            tsObj.tags = tags;

            var tsJson = path.format({
                dir: tsFolder,
                base: newFileName + '.json'
            });

            try {
                fs.writeFileSync(tsJson, JSON.stringify(tsObj), 'utf8');
            } catch (e) {
                console.error('write json file:', e);
            }

            completedCount++;
            maybePrintSummary();
        }
    });
});

// Finds the correct Flickr photo ID embedded in a filename by checking
// each numeric token against what JSON files actually exist on disk,
// rather than assuming the ID is always in the same position.
function getFlickrId(file) {
    if (file) {
        var filename = path.parse(file).name;
        var tokens = filename.split('_');
        var candidates = tokens.filter(function (token) {
            return /^\d+$/.test(token);
        });
        for (var i = 0; i < candidates.length; i++) {
            var candidateJson = path.format({ dir: jsonDir, base: 'photo_' + candidates[i] + '.json' });
            if (fs.existsSync(candidateJson)) {
                return candidates[i];
            }
        }
        // Nothing matched on disk - fall back to the last candidate so the
        // script still reports a clear error for genuinely missing items.
        if (candidates.length > 0) {
            return candidates[candidates.length - 1];
        }
    }
    return undefined;
}

function checkInAlbums(flickrId) {
    if (albums && albums.albums) {
        for (var i = albums.albums.length - 1; i >= 0; --i) {
            var album = albums.albums[i];
            if (album.photos) {
                if (album.photos.indexOf(flickrId) !== -1) {
                    return album;
                }
            }
        }
    }
    return undefined;
}

function cleanFileName(filename, arrToRemove) {
    arrToRemove.forEach(function (toRemove) {
        filename = filename.replace(toRemove, '');
    });
    return filename;
}

function generateID() {
    return Math.random().toString(36).substring(2) + (new Date()).getTime().toString(36);
}

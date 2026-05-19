// ─── Swap Layer Positions ─────────────────────────────────────────────────────
// Swaps the canvas positions of exactly two selected layers.
// Compatible with Photoshop CS6+
//
// FEATURES
// - Handles nested groups
// - Handles duplicate layer names
// - Canonical DOM layer map
// - Cross-validates Action Manager indices
// - Handles multiple targetLayers entry types
// - Safe ruler-unit restoration
// - Zero-area layer & empty group protection
// - Locked-layer protection
// - Single undo history state
//
// ARCHITECTURE
// - Action Manager is used ONLY for selection metadata.
// - DOM walk becomes the canonical source of truth.
// - AM data is validated against the canonical map.
// ──────────────────────────────────────────────────────────────────────────────

var DIAGNOSTIC_MODE = false;

// ─── Logging ─────────────────────────────────────────────────────────────────

function log(msg) {
    $.writeln(msg);
    if (DIAGNOSTIC_MODE) {
        alert("[DEBUG]\n" + msg);
    }
}

// ─── Document Check ──────────────────────────────────────────────────────────

if (app.documents.length === 0) {
    alert("Please open a document first.");
} else {
    var doc = app.activeDocument;
    log("Document: " + doc.name);

    // ─────────────────────────────────────────────────────────────────────────
    // Layer Map Initialization
    // ─────────────────────────────────────────────────────────────────────────

    var layerMap = [];
    var layerByID = {};
    var layerByItemIndex = {}; // Arrays handle dynamic AM index overlap safely
    var traversalCounter = 0;

    // ─────────────────────────────────────────────────────────────────────────
    // Build Canonical Layer Map
    // ─────────────────────────────────────────────────────────────────────────

    function buildLayerMap(layers, depth, parentPath) {
        depth = depth || 0;
        parentPath = parentPath || "";

        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            var layerPath = parentPath ? parentPath + "/" + layer.name : layer.name;

            try {
                var layerID;

                // Legacy CS6 fallback
                if (typeof layer.id !== "undefined") {
                    layerID = layer.id;
                } else {
                    var legacyRef = new ActionReference();
                    legacyRef.putName(charIDToTypeID("Lyr "), layer.name);
                    var legacyDesc = executeActionGet(legacyRef);
                    layerID = legacyDesc.getInteger(stringIDToTypeID("layerID"));
                }

                // Fetch descriptor BY ID
                var ref = new ActionReference();
                ref.putIdentifier(charIDToTypeID("Lyr "), layerID);
                var desc = executeActionGet(ref);

                var itemIndex = desc.getInteger(stringIDToTypeID("itemIndex"));

                var entry = {
                    layer: layer,
                    id: layerID,
                    itemIndex: itemIndex,
                    descriptor: desc,
                    name: layer.name,
                    typename: layer.typename,
                    depth: depth,
                    order: traversalCounter++,
                    path: layerPath
                };

                layerMap.push(entry);
                layerByID[entry.id] = entry;

                if (!layerByItemIndex[itemIndex]) {
                    layerByItemIndex[itemIndex] = [];
                }
                layerByItemIndex[itemIndex].push(entry);

                log("[" + entry.order + "] ID=" + entry.id + " | IDX=" + entry.itemIndex + " | " + entry.path);

            } catch (e) {
                log("Map build failed for '" + layer.name + "': " + e);
            }

            // Recurse into groups
            if (layer.typename === "LayerSet") {
                buildLayerMap(layer.layers, depth + 1, layerPath);
            }
        }
    }

    log("=== BUILDING CANONICAL LAYER MAP ===");
    buildLayerMap(doc.layers, 0, "");
    log("=== LAYER MAP COMPLETE ===");

    // ─────────────────────────────────────────────────────────────────────────
    // Resolve targetLayers Entry
    // ─────────────────────────────────────────────────────────────────────────

    function getAMIndexFromTargetEntry(targetLayers, i) {
        // Integer mode
        try { return targetLayers.getInteger(i); } catch (_) {}

        // Reference mode
        try {
            var ref = targetLayers.getReference(i);
            return ref.getIndex();
        } catch (_) {}

        // Object Descriptor mode
        try {
            var obj = targetLayers.getObjectValue(i);
            if (obj.hasKey(stringIDToTypeID("itemIndex"))) {
                return obj.getInteger(stringIDToTypeID("itemIndex"));
            }
        } catch (_) {}

        throw new Error("Unsupported targetLayers entry type.");
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Resolve Selected Layers
    // ─────────────────────────────────────────────────────────────────────────

    function getSelectedLayersFromMap() {
        var selectedLayers = [];

        try {
            var docRef = new ActionReference();
            docRef.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
            var docDesc = executeActionGet(docRef);

            if (!docDesc.hasKey(stringIDToTypeID("targetLayers"))) {
                log("targetLayers key not found.");
                return selectedLayers;
            }

            var targetLayers = docDesc.getList(stringIDToTypeID("targetLayers"));
            log("Action Manager reports " + targetLayers.count + " selected layer(s).");

            for (var i = 0; i < targetLayers.count; i++) {
                try {
                    var amIndex = getAMIndexFromTargetEntry(targetLayers, i);
                    log("Selection entry " + i + " -> AM index " + amIndex);

                    // FIX: targetLayers entries are 0-based; putIndex() expects 1-based.
                    // Without +1, every resolved layer was one position below the intended
                    // selection — causing the wrong pair of layers to be swapped.
                    var lookupRef = new ActionReference();
                    lookupRef.putIndex(charIDToTypeID("Lyr "), amIndex + 1);
                    var layerDesc = executeActionGet(lookupRef);

                    var trueItemIndex = layerDesc.getInteger(stringIDToTypeID("itemIndex"));
                    log("Resolved itemIndex: " + trueItemIndex);

                    var candidates = layerByItemIndex[trueItemIndex];

                    if (!candidates || candidates.length === 0) {
                        log("No canonical map match for itemIndex " + trueItemIndex);
                        continue;
                    }

                    var resolvedEntry = null;

                    // Match strictly using layerID key
                    if (layerDesc.hasKey(stringIDToTypeID("layerID"))) {
                        var amID = layerDesc.getInteger(stringIDToTypeID("layerID"));
                        log("AM layerID: " + amID);

                        for (var c = 0; c < candidates.length; c++) {
                            if (candidates[c].id === amID) {
                                resolvedEntry = candidates[c];
                                break;
                            }
                        }
                    }

                    // Do NOT fall back to candidates[0] — a failed strict match means
                    // we cannot safely identify the layer and should skip it entirely,
                    // rather than risk swapping an unintended sibling node.
                    if (!resolvedEntry) {
                        log("Strict validation failed: ID mismatch among map candidates.");
                        continue;
                    }

                    selectedLayers.push(resolvedEntry.layer);
                    log("Resolved selection -> '" + resolvedEntry.path + "'");

                } catch (e) {
                    log("Selection resolution failed at index " + i + ": " + e);
                }
            }

        } catch (e) {
            log("getSelectedLayersFromMap failed: " + e);
        }

        return selectedLayers;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Bounds Validation
    // ─────────────────────────────────────────────────────────────────────────

    function hasZeroArea(bounds) {
        var width  = Number(bounds[2]) - Number(bounds[0]);
        var height = Number(bounds[3]) - Number(bounds[1]);
        return (width === 0 || height === 0);
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Locked Layer Validation
    // ─────────────────────────────────────────────────────────────────────────

    function isLayerLocked(layer) {
        try { if (layer.allLocked)      return true; } catch (_) {}
        try { if (layer.positionLocked) return true; } catch (_) {}
        return false;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Main Control Flow
    // ─────────────────────────────────────────────────────────────────────────

    var selectedLayers = getSelectedLayersFromMap();

    log("=== FINAL SELECTED LAYERS ===");
    for (var s = 0; s < selectedLayers.length; s++) {
        log("[" + s + "] " + selectedLayers[s].name);
    }
    log("=============================");

    if (selectedLayers.length !== 2) {
        if (selectedLayers.length === 1) {
            alert("Only one selected layer was detected.\n\n" +
                  "If two layers are selected, try running the script\n" +
                  "through a Photoshop Action instead of:\n" +
                  "File \u2192 Scripts \u2192 Browse\n\n" +
                  "Enable DIAGNOSTIC_MODE for debugging.");
        } else {
            alert("Please select exactly two layers.");
        }
    } else {
        var layer1 = selectedLayers[0];
        var layer2 = selectedLayers[1];

        // Locked-layer guard
        if (isLayerLocked(layer1) || isLayerLocked(layer2)) {
            alert("One or both selected layers are position-locked.");
        } else {
            log("Swapping:\n'" + layer1.name + "'\n<->\n'" + layer2.name + "'");

            var originalUnits = app.preferences.rulerUnits;

            try {
                // Force pixels for reliable coordinate arithmetic
                app.preferences.rulerUnits = Units.PIXELS;

                // Read bounds
                var bounds1 = layer1.bounds;
                var bounds2 = layer2.bounds;

                // Zero-area protection — catches empty groups and dimensionless
                // layers (e.g. adjustment layers without a pixel mask)
                if (hasZeroArea(bounds1) || hasZeroArea(bounds2)) {
                    var faultyLayer  = hasZeroArea(bounds1) ? layer1 : layer2;
                    var typeString   = (faultyLayer.typename === "LayerSet")
                                       ? "an empty Group folder"
                                       : "a dimensionless layer (e.g. an unmasked adjustment layer)";

                    alert("Position Swap Failed:\n\n" +
                          "'" + faultyLayer.name + "' is recognized as " + typeString + ".\n" +
                          "It has no physical center point bounds and cannot be translated.");
                } else {
                    // Calculate centers
                    var cx1 = (Number(bounds1[0]) + Number(bounds1[2])) / 2;
                    var cy1 = (Number(bounds1[1]) + Number(bounds1[3])) / 2;
                    var cx2 = (Number(bounds2[0]) + Number(bounds2[2])) / 2;
                    var cy2 = (Number(bounds2[1]) + Number(bounds2[3])) / 2;

                    log("Layer 1 center: (" + cx1 + ", " + cy1 + ")");
                    log("Layer 2 center: (" + cx2 + ", " + cy2 + ")");

                    var deltaX = cx2 - cx1;
                    var deltaY = cy2 - cy1;

                    log("Delta: (" + deltaX + ", " + deltaY + ")");

                    // Swap function — called inside suspendHistory for single undo step
                    function performSwap() {
                        layer1.translate( deltaX,  deltaY);
                        layer2.translate(-deltaX, -deltaY);
                        log("Swap complete.");
                    }

                    doc.suspendHistory("Swap Layer Positions", "performSwap()");
                }

            } catch (e) {
                log("Swap failed: " + e);
                alert("An error occurred:\n\n" + e);
            } finally {
                // Always restore ruler units, even if an error occurred
                app.preferences.rulerUnits = originalUnits;
            }
        }
    }
}
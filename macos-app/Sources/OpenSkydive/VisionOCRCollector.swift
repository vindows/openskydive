import CoreGraphics
import Foundation
import Vision

public final class VisionOCRCollector: Sendable {
    private let maxNodes: Int
    private let minimumConfidence: Float

    public init(maxNodes: Int = 120, minimumConfidence: Float = 0.35) {
        self.maxNodes = maxNodes
        self.minimumConfidence = minimumConfidence
    }

    /// Runs fast Apple Neural Engine text recognition via `VNRecognizeTextRequest` and maps
    /// normalized bottom-left Vision boxes into top-left CoreGraphics display-point `AXNode(source: .ocr)` entries.
    public func recognizeText(in cgImage: CGImage, display: DisplayInfo) async -> [AXNode] {
        let maxCount = self.maxNodes
        let minConf = self.minimumConfidence

        return await Task.detached(priority: .userInitiated) {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .fast
            request.usesLanguageCorrection = false

            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            do {
                try handler.perform([request])
            } catch {
                return []
            }

            guard let observations = request.results, !observations.isEmpty else {
                return []
            }

            var nodes: [AXNode] = []
            nodes.reserveCapacity(min(observations.count, maxCount))

            for (index, observation) in observations.enumerated() {
                if nodes.count >= maxCount {
                    break
                }
                guard let candidate = observation.topCandidates(1).first else { continue }
                let trimmed = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, candidate.confidence >= minConf else { continue }

                // Vision boundingBox uses normalized [0, 1] coordinates with bottom-left origin.
                // Convert to top-left CoreGraphics global display-point coordinates.
                let box = observation.boundingBox
                let x = display.frame.x + Double(box.origin.x) * display.widthPoints
                let y = display.frame.y + Double(1.0 - box.origin.y - box.height) * display.heightPoints
                let width = Double(box.width) * display.widthPoints
                let height = Double(box.height) * display.heightPoints

                guard width >= 2, height >= 2 else { continue }

                nodes.append(
                    AXNode(
                        id: "ocr_\(index + 1)",
                        role: "OCRText",
                        title: trimmed,
                        value: nil,
                        description: String(format: "confidence:%.2f", candidate.confidence),
                        enabled: true,
                        focused: false,
                        bounds: Rect(x: x, y: y, width: width, height: height),
                        actions: ["AXPress"],
                        source: .ocr
                    )
                )
            }

            return nodes
        }.value
    }
}

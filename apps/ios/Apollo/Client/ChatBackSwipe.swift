import Foundation

/// Only an intentional horizontal edge swipe leaves a conversation; vertical scrolling stays in the chat.
enum ChatBackSwipe {
    static func accepts(startX: CGFloat, horizontal: CGFloat, vertical: CGFloat, opening: Bool) -> Bool {
        let distance = opening ? horizontal : -horizontal
        return (!opening || (startX >= 0 && startX < 28)) && distance > 0 && distance > abs(vertical) * 1.5
    }

    static func completes(startX: CGFloat, horizontal: CGFloat, vertical: CGFloat, predicted: CGFloat, opening: Bool) -> Bool {
        guard accepts(startX: startX, horizontal: horizontal, vertical: vertical, opening: opening) else { return false }
        let distance = opening ? horizontal : -horizontal
        let projected = opening ? predicted : -predicted
        return distance > 70 || (distance > 20 && projected > 140)
    }
}

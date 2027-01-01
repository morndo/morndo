import SwiftUI
import UIKit

/// Keeps UIKit's interactive edge pop available while the decision draws its own top line.
struct PhoneBackSwipe: UIViewControllerRepresentable {
    /// Off while the page itself has a step to go back to.
    var pops = true

    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) { controller.pops = pops }

    final class Controller: UIViewController, UIGestureRecognizerDelegate {
        private weak var gesture: UIGestureRecognizer?
        private weak var previousDelegate: (any UIGestureRecognizerDelegate)?
        private var previouslyEnabled = false
        var pops = true { didSet { setContentPop() } }

        /// iOS 26 also pops from a swipe anywhere in the page.
        private func setContentPop() {
            navigationController?.interactiveContentPopGestureRecognizer?.isEnabled = pops
        }

        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            setContentPop()
            guard let pop = navigationController?.interactivePopGestureRecognizer, pop.delegate !== self else { return }
            gesture = pop
            previousDelegate = pop.delegate
            previouslyEnabled = pop.isEnabled
            pop.delegate = self
            pop.isEnabled = true
        }

        override func viewDidDisappear(_ animated: Bool) {
            super.viewDidDisappear(animated)
            navigationController?.interactiveContentPopGestureRecognizer?.isEnabled = true
            guard let gesture, gesture.delegate === self else { return }
            gesture.delegate = previousDelegate
            gesture.isEnabled = previouslyEnabled
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let navigationController else { return false }
            return pops && navigationController.viewControllers.count > 1 && navigationController.transitionCoordinator == nil
        }
    }
}

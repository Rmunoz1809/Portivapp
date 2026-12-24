import UIKit
import WebKit
import Capacitor
import GoogleSignIn
import FacebookCore

/// Controlador de la app. Sólo añade una cosa sobre el de Capacitor: apagar el zoom.
///
/// El viewport y el CSS ya evitan que WKWebView amplíe al enfocar un campo, pero eso
/// es la capa web: si un `<meta>` se recalcula (el layout de iPad reescribe el suyo al
/// rotar) o una vista futura se olvida de la regla, el pinch vuelve. Fijar el zoom en
/// el scrollView del WebView lo cierra de raíz, y no hay forma de que la app quede
/// encallada a 2× como pasaba en el buscador de Watchlist.
class PortivViewController: CAPBridgeViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        // Chat de Portiv IA: el teclado se mueve como en ChatGPT (ver PVKeyboardBridge).
        PVKeyboardBridge.shared.attach(to: self)
        guard let scrollView = webView?.scrollView else { return }
        scrollView.minimumZoomScale = 1.0
        scrollView.maximumZoomScale = 1.0
        scrollView.zoomScale = 1.0
        scrollView.bouncesZoom = false
        // El doble-tap-zoom y el pinch son gestos del propio scrollView: sin este
        // recognizer, WebKit no tiene por dónde iniciar una ampliación.
        scrollView.pinchGestureRecognizer?.isEnabled = false
        // Sin rebote (19 nov 2026): al llegar arriba o abajo y seguir arrastrando, el WebView
        // se estiraba y dejaba ver una franja clara detrás de las cabeceras azul marino
        // (Noticias, Portafolio). La página se queda quieta en el límite, también en iPad y Mac.
        scrollView.bounces = false
        scrollView.alwaysBounceVertical = false
        scrollView.alwaysBounceHorizontal = false
        // iOS 26 (29 nov 2026): el borde superior del scroll lleva un difuminado claro bajo la
        // barra de estado en cuanto la página baja un poco, y sobre las cabeceras azul marino se
        // veía como una franja blanca arriba (Configuración en iPhone). Las cabeceras ya pintan
        // ese hueco; el efecto sobra.
        if #available(iOS 26.0, *) {
            scrollView.topEdgeEffect.isHidden = true
        }
    }

    // Plugins nativos propios del target App (no vienen de npm, así que `cap sync` no
    // los mete en packageClassList): se registran a mano aquí.
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(MetaEventsPlugin())
        bridge?.registerPluginInstance(WebSheetPlugin())
        bridge?.registerPluginInstance(AppReviewPlugin())
        bridge?.registerPluginInstance(ReportPdfPlugin())
    }
}

/// Teclado del chat de Portiv IA (8 dic 2026, «que se mueva como ChatGPT»).
///
/// WKWebView sólo se entera del teclado cuando ya terminó de subir (visualViewport cambia entre
/// ~100 y ~850 ms después del toque), así que el compositor del chat no podía subir A LA VEZ que
/// el teclado, como en una app nativa. Aquí se escucha el aviso nativo, que llega justo cuando
/// el teclado EMPIEZA a moverse, y se le pasa a la página (evento `pvnativekb`): el alto que tapa
/// el teclado, la duración y la curva exacta que UIKit usa para esa animación (leída una vez de
/// una vista de prueba animada con la misma curva). El JS mueve el compositor con eso.
///
/// La página también le habla (`webkit.messageHandlers.pvKb`): mientras el chat está abierto se
/// quita la barra «‹ › ✓» que WKWebView pone encima del teclado (en el chat no hay otros campos a
/// los que saltar y ChatGPT no la tiene; el resto de la app la conserva) y pide los toques
/// hápticos del envío y de la respuesta.
final class PVKeyboardBridge: NSObject, WKScriptMessageHandler {
    static let shared = PVKeyboardBridge()
    static var hideAccessory = false
    private static var swizzled = false
    private weak var controller: CAPBridgeViewController?
    private var curveJSON: String?
    private lazy var tap = UIImpactFeedbackGenerator(style: .light)
    private lazy var tick = UIImpactFeedbackGenerator(style: .soft)

    func attach(to vc: CAPBridgeViewController) {
        controller = vc
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(keyboardWillChange(_:)),
                       name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        nc.addObserver(self, selector: #selector(keyboardWillChange(_:)),
                       name: UIResponder.keyboardWillHideNotification, object: nil)
        vc.webView?.configuration.userContentController.add(self, name: "pvKb")
        Self.installAccessorySwizzle()
    }

    @objc private func keyboardWillChange(_ note: Notification) {
        guard let webView = controller?.webView, let info = note.userInfo else { return }
        let duration = (info[UIResponder.keyboardAnimationDurationUserInfoKey] as? NSNumber)?.doubleValue ?? 0.25
        let curve = (info[UIResponder.keyboardAnimationCurveUserInfoKey] as? NSNumber)?.intValue ?? 7
        var overlap: CGFloat = 0
        if note.name != UIResponder.keyboardWillHideNotification,
           let end = (info[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue)?.cgRectValue,
           let screen = webView.window?.windowScene?.screen {
            let r = webView.convert(end, from: screen.coordinateSpace)
            let b = webView.bounds
            // Sólo un teclado pegado abajo empuja el chat; el flotante del iPad no.
            if r.width > 0, r.minX < b.maxX, r.maxX > b.minX, r.maxY >= b.maxY - 1 {
                overlap = max(0, b.maxY - r.minY)
            }
        }
        let curveJS = curveJSON ?? measureCurve(duration: duration, curve: curve)
        // ts: hora del aviso (ms de reloj). El JS resta lo que tardó en llegarle y arranca la
        // curva ya adelantada, para no ir detrás del teclado.
        let ts = Int64(Date().timeIntervalSince1970 * 1000)
        // w: ancho de la vista en puntos. En iPad la página se dibuja a 1024 px escalados al ancho
        // real, así que el JS pasa el alto (puntos) a sus píxeles con innerWidth / w.
        let w = Int(webView.bounds.width.rounded())
        let js = "window.dispatchEvent(new CustomEvent('pvnativekb',{detail:{h:\(Int(overlap.rounded())),w:\(w),d:\(duration),c:\(curveJS),ts:\(ts)}}))"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    /// La curva del teclado (UIViewAnimationCurve 7) es privada: se anima una vista invisible con
    /// ella y se lee la animación que UIKit le puso (muelle o Bézier) para repetirla en el JS.
    private func measureCurve(duration: Double, curve: Int) -> String {
        guard duration > 0, let host = controller?.view else { return "null" }
        let probe = UIView(frame: CGRect(x: -20, y: -20, width: 1, height: 1))
        probe.isUserInteractionEnabled = false
        host.addSubview(probe)
        UIView.animate(withDuration: duration, delay: 0,
                       options: UIView.AnimationOptions(rawValue: UInt(curve) << 16),
                       animations: { probe.center = CGPoint(x: -20, y: 320) })
        var json = "null"
        if let anim = probe.layer.animation(forKey: "position") {
            if let s = anim as? CASpringAnimation {
                json = String(format: "{\"t\":\"spring\",\"m\":%.4f,\"k\":%.4f,\"c\":%.4f,\"v\":%.4f,\"d\":%.4f}",
                              s.mass, s.stiffness, s.damping, s.initialVelocity, s.duration)
            } else if let b = anim as? CABasicAnimation {
                var p1: [Float] = [0, 0], p2: [Float] = [0, 0]
                let tf = b.timingFunction ?? CAMediaTimingFunction(name: .default)
                tf.getControlPoint(at: 1, values: &p1)
                tf.getControlPoint(at: 2, values: &p2)
                json = String(format: "{\"t\":\"bezier\",\"p\":[%.4f,%.4f,%.4f,%.4f],\"d\":%.4f}",
                              p1[0], p1[1], p2[0], p2[1], b.duration)
            }
        }
        probe.layer.removeAllAnimations()
        probe.removeFromSuperview()
        if json != "null" { curveJSON = json }
        return json
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let show = body["accessory"] as? Bool { Self.hideAccessory = !show }
        if let kind = body["haptic"] as? String {
            if kind == "tick" { tick.impactOccurred(intensity: 0.45) } else { tap.impactOccurred() }
        }
    }

    /// WKContentView.inputAccessoryView devuelve la barra de formulario; con `hideAccessory`
    /// devuelve nil. Si la clase no tuviera su propia implementación se le añade una (así nunca se
    /// toca la de UIResponder, que comparten todas las vistas).
    private static func installAccessorySwizzle() {
        guard !swizzled, let cls = NSClassFromString("WKContentView") else { return }
        swizzled = true
        let sel = #selector(getter: UIResponder.inputAccessoryView)
        guard let method = class_getInstanceMethod(cls, sel) else { return }
        typealias Getter = @convention(c) (AnyObject, Selector) -> UIView?
        let original = unsafeBitCast(method_getImplementation(method), to: Getter.self)
        let block: @convention(block) (AnyObject) -> UIView? = { obj in
            PVKeyboardBridge.hideAccessory ? nil : original(obj, sel)
        }
        let imp = imp_implementationWithBlock(block)
        if !class_addMethod(cls, sel, imp, method_getTypeEncoding(method)) {
            method_setImplementation(method, imp)
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        // Meta App Events: lee FacebookAppID/ClientToken del Info.plist y, con
        // FacebookAutoLogAppEventsEnabled, registra solo la instalación y cada apertura
        // (fb_mobile_activate_app). Sin IDFA ni ATT: FacebookAdvertiserIDCollectionEnabled = NO.
        ApplicationDelegate.shared.application(application, didFinishLaunchingWithOptions: launchOptions)
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        // Restart any tasks that were paused (or not yet started) while the application was inactive. If the application was previously in the background, optionally refresh the user interface.
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    // ── Notificaciones push (APNs) ──
    // El plugin de Capacitor NO se engancha solo al AppDelegate: espera estos dos avisos
    // por NotificationCenter. Sin reenviarlos, `register()` se queda colgado para siempre:
    // el listener 'registration' del JS nunca dispara y tampoco llega un error. Silencio.
    func application(_ application: UIApplication,
                     didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications,
                                        object: deviceToken)
    }

    func application(_ application: UIApplication,
                     didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications,
                                        object: error)
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call

        // Google Sign-In vuelve por el URL scheme inverso del Client ID de iOS
        // (com.googleusercontent.apps.…). Si no le damos la URL al SDK, el callback
        // se pierde y el login nativo nunca resuelve.
        if GIDSignIn.sharedInstance.handle(url) {
            return true
        }
        // Meta sólo recibe sus propias URLs (fb2842022312837813://). Filtrar por scheme
        // evita que se quede con un portiv:// o con el retorno de SnapTrade.
        if url.scheme?.hasPrefix("fb") == true,
           ApplicationDelegate.shared.application(app, open: url, options: options) {
            return true
        }

        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}
 

// ── Ciclo de vida por escenas (obligatorio desde iOS/iPadOS 27) ──
// UIKit 27 ya no arranca apps con el ciclo antiguo de `UIApplicationDelegate` + `window`:
// aborta con EXC_BREAKPOINT antes de dibujar nada y el simulador se queda en negro.
// Capacitor 8 todavía genera la plantilla vieja, así que la escena se declara aquí.
//
// Ojo: con escenas las URLs entrantes YA NO pasan por `application(_:open:options:)`.
// Si no se reenvían desde aquí, el login de Google y los enlaces `portiv://` se pierden
// en silencio: sin callback y sin error.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene,
               willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        // La ventana la crea UIKit desde Main.storyboard (UISceneStoryboardFile en el
        // Info.plist). Aquí sólo se recoge lo que llegó en un arranque en frío.
        for context in connectionOptions.urlContexts {
            handle(url: context.url, options: context.options)
        }
        if let activity = connectionOptions.userActivities.first {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared,
                                                            continue: activity) { _ in }
        }
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            handle(url: context.url, options: context.options)
        }
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared,
                                                        continue: userActivity) { _ in }
    }

    @discardableResult
    private func handle(url: URL, options: UIScene.OpenURLOptions) -> Bool {
        // Mismo orden que en el AppDelegate: Google Sign-In, Meta (sólo fb…), Capacitor.
        if GIDSignIn.sharedInstance.handle(url) {
            return true
        }
        var appOptions: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: options.openInPlace]
        if let source = options.sourceApplication {
            appOptions[.sourceApplication] = source
        }
        if let annotation = options.annotation {
            appOptions[.annotation] = annotation
        }
        if url.scheme?.hasPrefix("fb") == true,
           ApplicationDelegate.shared.application(UIApplication.shared, open: url, options: appOptions) {
            return true
        }
        return ApplicationDelegateProxy.shared.application(UIApplication.shared,
                                                           open: url,
                                                           options: appOptions)
    }
}

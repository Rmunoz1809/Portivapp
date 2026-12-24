import UIKit
import WebKit
import Capacitor

/// «Exportar reporte» en PDF (24 dic 2026).
///
/// La web arma el documento (HTML propio, sin recursos externos) y llama
/// `Capacitor.Plugins.ReportPdf.share({ html, name, x, y, w, h, vw })`. WKWebView no tiene
/// `window.print()`, así que aquí se carga en un WKWebView que no se ve, se pagina en carta o A4
/// y se entrega: en iPhone y iPad con la hoja de compartir (guardar en Archivos, correo, imprimir)
/// y en Mac abriéndolo en Vista Previa, que ya sabe guardar, imprimir y compartir.
@objc(ReportPdfPlugin)
public class ReportPdfPlugin: CAPPlugin, CAPBridgedPlugin, WKNavigationDelegate {
    public let identifier = "ReportPdfPlugin"
    public let jsName = "ReportPdf"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "share", returnType: CAPPluginReturnPromise)
    ]

    private var renderer: WKWebView?
    private var pending: CAPPluginCall?

    @objc func share(_ call: CAPPluginCall) {
        guard let html = call.getString("html"), !html.isEmpty else {
            call.reject("Reporte vacío")
            return
        }
        DispatchQueue.main.async {
            guard let host = self.bridge?.viewController?.view else {
                call.reject("Sin ventana activa")
                return
            }
            guard self.pending == nil else {
                call.reject("Ya se está preparando un reporte")
                return
            }
            self.pending = call
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.defaultWebpagePreferences.allowsContentJavaScript = false
            let web = WKWebView(frame: CGRect(origin: .zero, size: Self.paper.size), configuration: config)
            web.navigationDelegate = self
            web.isUserInteractionEnabled = false
            web.accessibilityElementsHidden = true
            // Detrás de la app: tiene que estar en la jerarquía para que WebKit lo dibuje.
            host.insertSubview(web, at: 0)
            self.renderer = web
            web.loadHTMLString(html, baseURL: nil)
        }
    }

    public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // Un respiro para que WebKit termine de maquetar antes de paginar.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.deliver(webView) }
    }

    public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(error: "No se pudo preparar el reporte")
    }

    public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(error: "No se pudo preparar el reporte")
    }

    public func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish(error: "No se pudo preparar el reporte")
    }

    // MARK: - PDF

    /// Carta donde se usa carta; A4 en el resto.
    private static let paper: CGRect = {
        let letter: Set<String> = ["US", "CA", "MX", "VE", "CO", "CL", "PR", "GT", "SV", "CR", "PA", "DO", "NI", "HN", "PH"]
        let region: String
        if #available(iOS 16.0, macCatalyst 16.0, *) {
            region = Locale.current.region?.identifier ?? "US"
        } else {
            region = Locale.current.regionCode ?? "US"
        }
        return letter.contains(region) ? CGRect(x: 0, y: 0, width: 612, height: 792)
                                       : CGRect(x: 0, y: 0, width: 595.2, height: 841.8)
    }()

    private func deliver(_ webView: WKWebView) {
        guard let call = pending else { return }
        let pages = ReportPageRenderer(paper: Self.paper, english: call.getString("lang") == "en")
        pages.addPrintFormatter(webView.viewPrintFormatter(), startingAtPageAt: 0)
        let total = pages.numberOfPages
        guard total > 0 else { finish(error: "No se pudo preparar el reporte"); return }
        let data = NSMutableData()
        UIGraphicsBeginPDFContextToData(data, Self.paper, [kCGPDFContextCreator as String: "Portiv"])
        pages.prepare(forDrawingPages: NSRange(location: 0, length: total))
        for index in 0..<total {
            UIGraphicsBeginPDFPage()
            pages.drawPage(at: index, in: UIGraphicsGetPDFContextBounds())
        }
        UIGraphicsEndPDFContext()

        let raw = call.getString("name") ?? "Portiv - Reporte"
        let name = raw.components(separatedBy: CharacterSet(charactersIn: "/\\:?%*|\"<>")).joined(separator: "-")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(name).appendingPathExtension("pdf")
        do {
            try data.write(to: url, options: .atomic)
        } catch {
            finish(error: "No se pudo guardar el reporte")
            return
        }
        clean()

        #if targetEnvironment(macCatalyst)
        UIApplication.shared.open(url, options: [:]) { opened in
            opened ? call.resolve(["pages": total]) : call.reject("No se pudo abrir el reporte")
        }
        #else
        present(url, pages: total, call: call)
        #endif
    }

    private func present(_ url: URL, pages: Int, call: CAPPluginCall) {
        guard let host = bridge?.viewController, let web = bridge?.webView else {
            call.reject("Sin ventana activa")
            return
        }
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        // En iPad la hoja es un globo y sale del botón. La web mide en píxeles CSS y en iPad la
        // página va escalada: se convierte con el ancho real del WebView.
        if let pop = sheet.popoverPresentationController {
            let width = call.getDouble("vw") ?? 0
            let k = width > 0 ? web.bounds.width / CGFloat(width) : 1
            pop.sourceView = web
            pop.sourceRect = CGRect(x: CGFloat(call.getDouble("x") ?? 0) * k, y: CGFloat(call.getDouble("y") ?? 0) * k,
                                    width: max(1, CGFloat(call.getDouble("w") ?? 1) * k), height: max(1, CGFloat(call.getDouble("h") ?? 1) * k))
        }
        var top: UIViewController = host
        while let presented = top.presentedViewController { top = presented }
        // La web recupera su botón en cuanto la hoja está arriba, sin esperar a que se cierre.
        top.present(sheet, animated: true) { call.resolve(["pages": pages]) }
    }

    private func finish(error message: String) {
        let call = pending
        clean()
        call?.reject(message)
    }

    private func clean() {
        renderer?.navigationDelegate = nil
        renderer?.removeFromSuperview()
        renderer = nil
        pending = nil
    }
}

/// Página con márgenes y pie («Portiv · Página 1 de 2»).
private final class ReportPageRenderer: UIPrintPageRenderer {
    private let paper: CGRect
    private let english: Bool

    /// `english`: el idioma elegido dentro de Portiv, no el del teléfono.
    init(paper: CGRect, english: Bool) {
        self.paper = paper
        self.english = english
        super.init()
        footerHeight = 26
    }

    override var paperRect: CGRect { paper }
    override var printableRect: CGRect { paper.insetBy(dx: 36, dy: 34) }

    override func drawFooterForPage(at pageIndex: Int, in footerRect: CGRect) {
        let text = english ? "Portiv · Page \(pageIndex + 1) of \(numberOfPages)" : "Portiv · Página \(pageIndex + 1) de \(numberOfPages)"
        let style = NSMutableParagraphStyle()
        style.alignment = .right
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: 8), .paragraphStyle: style,
            .foregroundColor: UIColor(red: 0.40, green: 0.45, blue: 0.54, alpha: 1)
        ]
        // El rectángulo que da UIKit llega hasta el borde del papel: el ancho, el de los márgenes.
        let area = printableRect.insetBy(dx: 7, dy: 0)
        (text as NSString).draw(in: CGRect(x: area.minX, y: footerRect.minY + 12, width: area.width, height: 14), withAttributes: attrs)
    }
}

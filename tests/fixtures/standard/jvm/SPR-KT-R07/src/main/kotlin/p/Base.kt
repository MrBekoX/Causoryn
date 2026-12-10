package p

import java.util.UUID
import org.springframework.web.bind.annotation.GetMapping

abstract class Base {
    @GetMapping("/s")
    open fun s(id: kotlin.String): String = ""

    @GetMapping("/i")
    open fun i(id: Int): String = ""

    @GetMapping("/m")
    open fun m(m: Map<String, String>): String = ""

    @GetMapping("/e")
    open fun e(m: Map.Entry<String, String>): String = ""

    @GetMapping("/u")
    open fun u(id: UUID): String = ""

    @GetMapping("/n")
    open fun n(id: String?): String = ""

    @GetMapping("/l")
    open fun l(id: Long): String = ""

    @GetMapping("/a")
    open fun a(id: java.util.ArrayList<String>): String = ""
}

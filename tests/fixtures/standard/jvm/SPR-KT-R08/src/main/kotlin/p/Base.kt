package p

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RequestParam

typealias UserId = String

abstract class Base {
    @GetMapping("/a")
    open fun a(@RequestParam id: UserId): String = ""

    @GetMapping("/b")
    open fun b(@RequestParam ids: java.util.Optional<String>): String = ""

    @GetMapping("/c")
    open fun c(@RequestParam ids: kotlin.collections.List<String>): String = ""
}

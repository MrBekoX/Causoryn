package p

import java.util.UUID
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable

abstract class Base {
    @GetMapping("/a/{id}")
    open fun a(@PathVariable id: UUID): String = ""

    @GetMapping("/b/{id}")
    open fun b(@PathVariable id: Long): String = ""

    @GetMapping("/c")
    open fun c(ids: List<String>): String = ""
}

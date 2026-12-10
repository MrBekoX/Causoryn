package p

import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.RestController

open class Base {
    @GetMapping("/a")
    open fun find(id: String): String = ""

    @GetMapping("/b")
    open fun other(id: String): String = ""
}

@RestController
class Sub : Base() {
    fun find(id: Long): String = ""

    override fun other(id: String): String = ""
}

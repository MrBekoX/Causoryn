package p

import org.springframework.web.bind.annotation.RestController

@RestController
class Sub : Base() {
    override fun a(id: java.util.UUID): String = "x"
    override fun b(id: kotlin.Long): String = "x"
    override fun c(ids: List<String>): String = "x"
}

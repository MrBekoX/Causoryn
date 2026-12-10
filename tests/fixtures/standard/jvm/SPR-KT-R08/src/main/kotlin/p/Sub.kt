package p

import java.util.Optional
import org.springframework.web.bind.annotation.RestController

@RestController
class Sub : Base() {
    override fun a(id: String): String = "x"
    override fun b(ids: Optional<String>): String = "x"
    override fun c(ids: List<String>): String = "x"
}

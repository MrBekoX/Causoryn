package p
import org.springframework.web.bind.annotation.*

class Svc

@RestController
@RequestMapping("/a")
class A(private val svc: Svc) {
  @GetMapping("/s") suspend fun s(): String = ""
  @GetMapping("/e") fun e() = "e"
}

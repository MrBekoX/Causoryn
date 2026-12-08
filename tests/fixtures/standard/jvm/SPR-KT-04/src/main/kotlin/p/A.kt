package p
import org.springframework.web.bind.annotation.*

const val BASE = "/api"

@RestController
@RequestMapping(BASE)
class A {
  @GetMapping("/x") fun x(): String = ""
}

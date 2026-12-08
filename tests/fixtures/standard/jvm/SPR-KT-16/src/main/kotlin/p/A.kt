package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/o")
object A {
  @GetMapping("/x") fun x(): String = ""
}

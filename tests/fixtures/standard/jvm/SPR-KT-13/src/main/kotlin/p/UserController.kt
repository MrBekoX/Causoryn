package p
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/users")
class UserController : CrudBase<String>()

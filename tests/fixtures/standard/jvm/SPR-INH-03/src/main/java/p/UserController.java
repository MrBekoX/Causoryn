package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/users")
public class UserController extends CrudBase<String> {
  @GetMapping public String list() { return ""; }
}

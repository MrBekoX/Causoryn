package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a0")
public class A0 {
  @GetMapping("/a") @PostMapping("/b")
  public String h() { return ""; }
}

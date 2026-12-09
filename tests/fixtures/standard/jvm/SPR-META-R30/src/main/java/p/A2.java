package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a2")
public class A2 {
  @RequestMapping("/a") @GetMapping("/b")
  public String h() { return ""; }
}

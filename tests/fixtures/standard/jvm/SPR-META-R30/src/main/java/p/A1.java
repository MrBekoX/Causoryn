package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a1")
public class A1 {
  @Mine("/a") @PostMapping("/b")
  public String h() { return ""; }
}

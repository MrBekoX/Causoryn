package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a0")
public class A0 {
  @L1
  public String h() { return ""; }
}

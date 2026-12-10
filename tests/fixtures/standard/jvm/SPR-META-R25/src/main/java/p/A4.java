package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a4")
public class A4 {
  @L2(path = "/x")
  public String h() { return ""; }
}

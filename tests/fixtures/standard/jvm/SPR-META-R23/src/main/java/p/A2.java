package p;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/a2")
public class A2 {
  @AdminGet(path = "/y")
  public String h() { return ""; }
}

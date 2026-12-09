package p;
import org.springframework.web.bind.annotation.*;

@RestController
@Base(path = "/c1")
public class A1 {
  @Verb(value = "/x", method = RequestMethod.POST)
  public String h() { return ""; }
}

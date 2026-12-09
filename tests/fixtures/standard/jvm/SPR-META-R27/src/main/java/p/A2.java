package p;
import org.springframework.web.bind.annotation.*;

@RestController
@Verb("/c2")
public class A2 {
  @Verb(method = RequestMethod.PUT)
  public String h() { return ""; }
}

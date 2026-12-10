package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;
import org.springframework.web.bind.annotation.*;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@JsonGet
public @interface AdminGet {
  @AliasFor(annotation = RequestMapping.class, attribute = "path")
  String[] value() default {};
}

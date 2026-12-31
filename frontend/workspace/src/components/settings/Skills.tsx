import { Show, type ParentComponent } from "solid-js"
import { useParams } from "@solidjs/router"
import SkillsPage from "@/atlas/SkillsPage"
import { currentDirectory, currentProjectID } from "@/utils/base64"
import "./skills.css"

export { skillIconFor } from "@/atlas/SkillsPage"

export const SkillsFrame: ParentComponent = (props) => (
  <section class="settings-skills" aria-label="Skills settings">
    {props.children}
  </section>
)

const Skills = () => {
  const params = useParams()
  return (
    <SkillsFrame>
      <Show when={JSON.stringify([params.dir, currentDirectory()])} keyed>
        <SkillsPage
          embedded
          scope={JSON.stringify([params.dir])}
          project={currentDirectory() ? { directory: currentDirectory(), projectID: currentProjectID() } : undefined}
        />
      </Show>
    </SkillsFrame>
  )
}

export default Skills

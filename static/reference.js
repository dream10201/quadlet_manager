import { systemd } from "./systemd.js";

export const fields = new Map(Object.entries({
  Container: "Image ContainerName Network PublishPort Volume Environment EnvironmentFile AutoUpdate Exec Pod User Group WorkingDir HostName AddHost AddDevice DNS Secret HealthCmd HealthInterval HealthRetries HealthTimeout HealthStartPeriod HealthOnFailure StartWithPod Notify Pull Entrypoint Label LogDriver LogOpt Mount NetworkAlias NoNewPrivileges ReadOnly Rootfs ShmSize Tmpfs Timezone UserNS AddCapability DropCapability SecurityLabelDisable StopTimeout Annotation AppArmor CgroupsMode ContainersConfModule DNSOption DNSSearch EnvironmentHost ExposeHostPort GIDMap GlobalArgs GroupAdd HealthLogDestination HealthMaxLogCount HealthMaxLogSize HealthStartupCmd HealthStartupInterval HealthStartupRetries HealthStartupSuccess HealthStartupTimeout HttpProxy ImageVolume IP IP6 Mask Memory PidsLimit PodmanArgs ReadOnlyTmpfs ReloadCmd ReloadSignal Retry RetryDelay RunInit SeccompProfile SecurityLabelFileType SecurityLabelLevel SecurityLabelNested SecurityLabelType ServiceName StopSignal SubGIDMap SubUIDMap Sysctl UIDMap Ulimit Umask Unmask",
  Network: "NetworkName Driver Subnet Gateway IPRange IPv6 Internal DisableDNS DNS Label Options ContainersConfModule GlobalArgs InterfaceName IPAMDriver NetworkDeleteOnStop PodmanArgs ServiceName",
  Volume: "VolumeName Driver Device Type Options Copy User Group Image Label ContainersConfModule GID GlobalArgs PodmanArgs ServiceName UID",
  Pod: "PodName Network PublishPort Volume UserNS AddHost DNS HostName NetworkAlias ShmSize StopTimeout ContainersConfModule DNSOption DNSSearch ExitPolicy GIDMap GlobalArgs IP IP6 Label PodmanArgs ServiceName SubGIDMap SubUIDMap UIDMap",
  Kube: "Yaml ConfigMap Network PublishPort AutoUpdate KubeDownForce ExitCodePropagation LogDriver SetWorkingDirectory UserNS ContainersConfModule GlobalArgs PodmanArgs ServiceName",
  Image: "Image ImageTag Arch AuthFile CertDir OS Policy Retry RetryDelay TLSVerify Variant AllTags ContainersConfModule Creds DecryptionKey GlobalArgs PodmanArgs ServiceName",
  Build: "ImageTag File SetWorkingDirectory BuildArg Environment Network Label Target Pull Secret TLSVerify Volume Annotation Arch AuthFile ContainersConfModule DNS DNSOption DNSSearch ForceRM GlobalArgs GroupAdd IgnoreFile PodmanArgs Retry RetryDelay ServiceName Variant",
  Artifact: "Artifact AuthFile CertDir Retry RetryDelay TLSVerify ContainersConfModule Creds DecryptionKey GlobalArgs PodmanArgs Quiet ServiceName",
  Quadlet: "DefaultDependencies SetMountsDependency",
}).map(([section, keys]) => [section, keys.split(" ")]));

for (const section of ["Unit", "Service", "Install"]) {
  fields.set(section, []);
}
for (const [key, option] of systemd) fields.get(option.section).push(key);

const index = new Map();
for (const [section, keys] of fields) {
  index.set(section, new Map(keys.map((key) => [key.toLowerCase(), key])));
}

export function placements(group, key) {
  const result = [];
  for (const section of [group, "Unit", "Service", "Install", "Quadlet"]) {
    const name = index.get(section)?.get(key.toLowerCase());
    if (name) result.push({ section, key: name });
  }
  return result;
}

export const sections = {
  Unit: "定义单元描述、启动条件、依赖和先后顺序。",
  Service: "设置生成的 systemd 服务的进程行为与资源限制。",
  Install: "指定哪些目标或单元会引用本服务。",
  Quadlet: "调整 Quadlet 生成服务时添加的默认依赖。",
  Container: "定义容器的镜像、命令、网络和挂载。",
  Pod: "定义共享网络等资源的一组容器。",
  Kube: "通过 Kubernetes YAML 描述工作负载。",
  Network: "定义供容器或 Pod 使用的网络。",
  Volume: "定义可复用的命名卷。",
  Build: "定义从构建上下文生成镜像的方式。",
  Image: "指定要获取的容器镜像。",
  Artifact: "指定要从仓库获取的 OCI 制品。",
};

const meanings = {
  "Quadlet.DefaultDependencies": "决定 Quadlet 是否额外加入等待网络就绪的依赖，默认开启。",
  SetMountsDependency: "控制挂载源依赖强度，可选 Requires、Wants 或 None。",
  ServiceName: "覆盖生成的服务名，值中不带 .service 后缀。",
  GlobalArgs: "向 Podman 传递全局参数。",
  PodmanArgs: "向对应的 Podman 子命令追加参数，可能与已有字段重复。",
  ContainersConfModule: "指定应加载的 containers.conf 配置模块。",
  Image: "选择容器镜像，也可引用本地 .image 或 .build 文件。",
  "Image.Image": "指定要拉取或导入的源镜像。",
  "Volume.Image": "选择 image 驱动用作卷来源的镜像。",
  Rootfs: "直接使用指定目录作为容器根文件系统，与 Image 互斥。",
  ContainerName: "指定 Podman 容器名，与生成的服务名相互独立。",
  Pod: "将容器加入指定 .pod 文件定义的 Pod。",
  PodName: "覆盖默认的 Pod 名称。",
  StartWithPod: "控制关联 Pod 创建后是否同时启动此容器。",
  ExitPolicy: "指定最后一个容器退出后，Pod 停止还是保留。",
  Exec: "指定传给容器入口程序的命令和参数。",
  Entrypoint: "替换镜像定义的入口程序。",
  WorkingDir: "指定容器内进程的工作目录。",
  User: "指定容器内进程的用户或 UID。",
  Group: "指定容器内进程的主组，需要同时设置 User。",
  GroupAdd: "为进程增加附加组。",
  Environment: "向容器传入环境变量，可分多行指定。",
  "Build.Environment": "给构建生成的镜像设置环境变量。",
  EnvironmentFile: "从文件读取注入容器的环境变量。",
  EnvironmentHost: "控制是否把宿主机环境变量传入容器。",
  HttpProxy: "控制是否传递宿主机的代理环境变量。",
  Timezone: "设置容器使用的时区。",
  Annotation: "附加 OCI 注解。",
  Label: "写入用于标识或筛选资源的标签。",
  AutoUpdate: "声明镜像自动更新策略。registry 比较远端镜像，local 比较本地镜像。",
  Pull: "选择使用现有镜像或拉取镜像的策略。",
  Policy: "定义获取镜像时的拉取策略。",
  Retry: "指定操作失败后的重试次数。",
  RetryDelay: "指定两次重试之间的等待时间。",
  StopSignal: "指定请求容器退出时发送的信号。",
  StopTimeout: "容器停止时等待正常退出的秒数。",
  Notify: "控制就绪通知由容器运行时、应用或健康检查提供。",
  RunInit: "在容器内加入负责转发信号和回收子进程的初始化进程。",
  ReloadCmd: "配置服务重读配置时的容器内命令，与 ReloadSignal 互斥。",
  ReloadSignal: "配置服务重读配置时发往容器的信号，与 ReloadCmd 互斥。",
  LogDriver: "指定容器日志的记录方式。",
  LogOpt: "向日志驱动传递选项。",
  HealthCmd: "设置常规健康检查命令。",
  HealthInterval: "指定两次常规健康检查之间的间隔。",
  HealthTimeout: "指定单次常规健康检查的超时时间。",
  HealthRetries: "指定判定不健康前允许的连续检查失败次数。",
  HealthStartPeriod: "设置启动宽限期，期间的检查失败暂不计入阈值。",
  HealthOnFailure: "指定容器变为不健康时采取的动作。",
  HealthLogDestination: "指定健康检查结果的存放位置。",
  HealthMaxLogCount: "限制保留的健康检查日志条数。",
  HealthMaxLogSize: "限制单条健康检查日志的大小。",
  HealthStartupCmd: "指定常规检查开始前的启动健康检查命令。",
  HealthStartupInterval: "指定启动健康检查之间的间隔。",
  HealthStartupRetries: "限制启动健康检查的重试次数。",
  HealthStartupSuccess: "设定进入常规检查前所需的成功次数。",
  HealthStartupTimeout: "指定单次启动健康检查的超时时间。",
  PublishPort: "将宿主机端口映射到容器端口，未指定协议时使用 TCP。",
  ExposeHostPort: "声明容器暴露的端口，不分配宿主机端口。",
  Network: "指定网络模式或要加入的网络，可引用 .network 文件。",
  "Build.Network": "设置镜像构建期间 RUN 指令使用的网络。",
  NetworkAlias: "为资源指定同一网络内可解析的别名。",
  NetworkName: "覆盖自动生成的网络名。",
  NetworkDeleteOnStop: "决定服务停止时是否删除网络。",
  HostName: "指定网络命名空间中的主机名。",
  AddHost: "向 hosts 文件添加主机名和地址映射。",
  DNS: "设置 DNS 服务器地址。",
  DNSOption: "附加 DNS 解析器选项。",
  DNSSearch: "设置 DNS 搜索域。",
  DisableDNS: "关闭此网络的 DNS 服务。",
  IP: "指定静态 IPv4 地址。",
  IP6: "指定静态 IPv6 地址。",
  IPv6: "控制网络是否支持 IPv6。",
  Subnet: "指定网络的 CIDR 子网。",
  Gateway: "为子网指定网关地址。",
  IPRange: "限制自动分配地址的范围，需要对应的 Subnet。",
  IPAMDriver: "选择 IP 地址管理方式。",
  InterfaceName: "指定网络使用的接口名。",
  Internal: "限制网络与外部网络之间的连接。",
  Driver: "选择创建网络所用的驱动。",
  Options: "指定网络驱动的附加选项。",
  Volume: "把命名卷或宿主机路径挂载到容器目录。",
  "Build.Volume": "将宿主机目录挂载到构建过程，不能使用命名卷。",
  Mount: "通过 type、source、target 等参数描述挂载。",
  Tmpfs: "为容器目录提供临时内存文件系统。",
  ReadOnly: "控制容器根文件系统是否只读，独立挂载另行决定。",
  ReadOnlyTmpfs: "控制只读根文件系统上常用临时目录的可写挂载。",
  ImageVolume: "决定如何处理镜像预先声明的卷。",
  VolumeName: "覆盖自动生成的卷名。",
  Device: "指定卷驱动使用的设备或源路径。",
  Copy: "首次使用卷时是否复制镜像挂载点内的原有文件。",
  "Volume.Driver": "选择创建卷所用的驱动。",
  "Volume.Type": "指定挂载卷所用的文件系统类型。",
  "Volume.Options": "传递卷的挂载选项。",
  "Volume.User": "向挂载操作传递卷所有者的用户名或 UID。",
  "Volume.Group": "向挂载操作传递卷所属的组名或 GID。",
  UID: "指定卷所有者的数字 UID。",
  GID: "指定卷所属组的数字 GID。",
  ShmSize: "设置 /dev/shm 共享内存大小。",
  Memory: "指定容器可使用的内存上限。",
  PidsLimit: "限制容器内的进程数量。",
  CgroupsMode: "控制 Podman 管理容器控制组的方式。",
  Ulimit: "设置进程级资源软限制和硬限制。",
  Umask: "设置新建文件的权限掩码。",
  Secret: "引用 Podman 管理的机密数据。",
  UserNS: "指定用户命名空间和身份映射模式。",
  UIDMap: "自定义容器 UID 与宿主机 UID 的映射。",
  GIDMap: "自定义容器 GID 与宿主机 GID 的映射。",
  SubUIDMap: "选择用于 UID 映射的从属用户 ID 范围。",
  SubGIDMap: "选择用于 GID 映射的从属组 ID 范围。",
  NoNewPrivileges: "阻止进程通过执行新程序获得额外权限。",
  AddCapability: "为容器进程增加 Linux 能力。",
  DropCapability: "移除容器进程的 Linux 能力。",
  AddDevice: "将宿主机设备提供给容器。",
  Mask: "屏蔽容器中的指定路径。",
  Unmask: "解除对指定路径的默认屏蔽。",
  SeccompProfile: "选择系统调用过滤配置。",
  AppArmor: "选择 AppArmor 安全配置。",
  SecurityLabelDisable: "控制是否禁用 SELinux 标签隔离。",
  SecurityLabelFileType: "指定文件使用的 SELinux 类型。",
  SecurityLabelLevel: "指定 SELinux 安全级别。",
  SecurityLabelNested: "控制是否允许嵌套使用 SELinux 标签。",
  SecurityLabelType: "指定容器进程的 SELinux 类型。",
  Sysctl: "设置命名空间内允许修改的内核参数。",
  Yaml: "指定工作负载的 Kubernetes YAML 路径，可重复指定。",
  ConfigMap: "指定要提供给工作负载的 ConfigMap 文件。",
  KubeDownForce: "控制清理工作负载时是否同时移除关联卷。",
  ExitCodePropagation: "决定哪些容器的退出状态会影响工作负载的退出码。",
  SetWorkingDirectory: "为构建指定上下文目录、URL 或相对路径基准。",
  "Kube.SetWorkingDirectory": "将工作目录设为 YAML 或 Quadlet 文件所在目录。",
  File: "指定用于构建镜像的 Containerfile 路径或 URL。",
  ImageTag: "为构建结果命名，其他 Quadlet 引用时使用首个标签。",
  "Image.ImageTag": "指定从归档导入后供其他单元引用的完整镜像名。",
  BuildArg: "给镜像构建传递参数。",
  IgnoreFile: "指定构建上下文中应忽略的文件规则。",
  Target: "选择多阶段构建的目标阶段。",
  ForceRM: "控制构建失败后是否也删除中间容器。",
  AllTags: "是否拉取仓库中的全部标签。",
  Artifact: "指定要获取的 OCI 制品完整引用。",
  Arch: "选择目标处理器架构。",
  OS: "选择目标操作系统。",
  Variant: "指定目标架构的变体。",
  AuthFile: "指定访问镜像仓库使用的认证文件。",
  CertDir: "指定访问仓库使用的证书目录。",
  Creds: "指定仓库认证凭据，明文写入会留在文件中。",
  DecryptionKey: "指定解密内容时使用的密钥材料。",
  TLSVerify: "控制访问仓库时是否强制 HTTPS 和证书验证。",
  Quiet: "减少拉取制品时的进度输出。",
};

export function meaning(section, key) {
  if (!key || index.get(section)?.get(key.toLowerCase()) !== key) return null;
  const option = systemd.get(key);
  if (option?.section === section) return option.description;
  return meanings[section + "." + key] ?? meanings[key];
}

export function manual(section, key) {
  if (["Unit", "Install", "Service"].includes(section)) {
    const option = systemd.get(key);
    const page = option?.section === section ? option.page : section === "Service" ? "service" : "unit";
    const anchor = option?.section === section ? "#" + encodeURI(option.anchor) : "";
    return "https://www.freedesktop.org/software/systemd/man/latest/systemd." + page + ".html" + anchor;
  }
  const group = section.toLowerCase();
  const anchor = section === "Quadlet" ? "quadlet-section-quadlet" : group + "-units-" + group;
  return "https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html#" + anchor;
}

export function directoryHelp(key, value, group) {
  if (key !== "StateDirectory" || !value) return "";
  const name = value.split(/[\s:]/, 1)[0];
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(name) || name.split("/").includes("..")) return "";
  const mount = group === "Container" ? " 让容器通过 /data 访问时，可在 [Container] 添加 Volume=%S/" + name + ":/data。" : "";
  return "系统服务通常创建 /var/lib/" + name + "，用户服务创建 $XDG_STATE_HOME/" + name + "。服务停止后目录保留。" + mount;
}

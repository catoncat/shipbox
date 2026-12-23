import re,glob,os
h=open('dist/index.html').read()
css=open(glob.glob('dist/assets/*.css')[0]).read(); js=open(glob.glob('dist/assets/*.js')[0]).read()
h=re.sub(r'\s*<link rel="stylesheet"[^>]*>','',h); h=re.sub(r'\s*<script type="module"[^>]*></script>','',h)
h=h.replace('</head>','<style>'+css+'</style>\n</head>').replace('</body>','<script type="module">'+js.replace('</script','<\\/script')+'</script>\n</body>')
os.makedirs('out',exist_ok=True); open('out/index.html','w').write(h); print(len(h),'lightningcss' in h,'light-dark(' in h)
